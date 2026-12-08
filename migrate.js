/**
 * Runs a full migration for the repos in config.js, one step at a time:
 * checks, clone, fetch, rewriteRefs, size check, push, createBranches, createIssues,
 * createComments, updateIssues, deleteBranches, createReleases
 *
 * Finished steps are recorded in ./<repo>/migrate-progress.json. If a step fails, fix the cause and
 * run `npm run migrate` again: it continues at the step that failed.
 * All output is also appended to ./<repo>/migrate.log
 *
 * Usage: npm run migrate
 *        npm run migrate -- --size-ok   (continue after the size check, e.g. once BFG has been run)
 */
const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs-extra')
const request = require('request-promise')

const config = require('./config')
const { webHost } = require('./utils')

process.chdir(__dirname)

const repo = config.source.repo
const progressPath = path.join(repo, 'migrate-progress.json')
const statePath = path.join(repo, 'state.json')
const logPath = path.join(repo, 'migrate.log')
const mirrorPath = `${repo}.git`
const sizeLimit = 1024 * 1024 * 1024 // github.com recommends repos under 1 GB
const sizeOk = process.argv.includes('--size-ok')

const gitUrl = ({ baseUrl, org, repo }) => `git@${new URL(webHost(baseUrl)).hostname}:${org}/${repo}.git`
const sourceGitUrl = gitUrl(config.source)
const targetGitUrl = gitUrl(config.target)

const log = (...lines) => {
  for (const line of lines) {
    console.log(line)
    fs.appendFileSync(logPath, `${line}\n`)
  }
}

const readJson = (file, fallback) => fs.pathExistsSync(file) ? JSON.parse(fs.readFileSync(file)) : fallback

/**
 * Runs a command, showing and logging its output as it comes
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
const run = (cmd, args) => new Promise(resolve => {
  log(`> ${cmd === process.execPath ? 'node' : cmd} ${args.join(' ')}`)
  const child = spawn(cmd, args)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', data => {
    stdout += data
    process.stdout.write(data)
    fs.appendFileSync(logPath, data)
  })
  child.stderr.on('data', data => {
    stderr += data
    process.stderr.write(data)
    fs.appendFileSync(logPath, data)
  })
  child.on('error', err => resolve({ code: -1, stdout, stderr: `${stderr}${err.message}` }))
  child.on('close', code => resolve({ code, stdout, stderr }))
})

// Node prints deprecation and other warnings to stderr; those are not errors
const stderrErrors = (stderr) => stderr
  .split(/\r?\n/)
  .filter(line => line.trim() && !/^\(node:\d+\)|--trace-(deprecation|warnings)/.test(line))

/**
 * Runs a step script. Most scripts log errors and still exit 0, so their output is checked as well
 * @param {string} script
 * @param {(stdout: string) => string | null} [check] returns a failure reason, or null
 * @returns {Promise<string | null>} failure reason, or null on success
 */
const runScript = async (script, check = () => null) => {
  const { code, stdout, stderr } = await run(process.execPath, [script])
  if (code !== 0) {
    return `${script} exited with code ${code}`
  }
  if (stderrErrors(stderr).length) {
    return `${script} printed an error (see above)`
  }
  return check(stdout)
}

const runGit = async (args) => {
  const { code } = await run('git', args)
  return code === 0 ? null : `git exited with code ${code}`
}

/**
 * Messages printed on the line after a "marker" line, ignoring those that match `okPattern`
 * (e.g. "already exists", which is expected when a step is rerun)
 */
const failuresAfter = (stdout, marker, okPattern) => {
  const lines = stdout.split(/\r?\n/)
  return lines
    .map((line, i) => line.startsWith(marker) ? `${line} ${lines[i + 1] || ''}`.trim() : null)
    .filter(line => line && !okPattern.test(line))
}

const dirSize = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .reduce((sum, entry) => {
    const entryPath = path.join(dir, entry.name)
    return sum + (entry.isDirectory() ? dirSize(entryPath) : fs.statSync(entryPath).size)
  }, 0)

const targetHeaders = {
  'Accept': 'application/vnd.github.v3+json',
  'User-Agent': 'node.js'
}
if (config.target.token) {
  targetHeaders['Authorization'] = `token ${config.target.token}`
}

const steps = [
  {
    name: 'clone',
    hint: `Check that your SSH key can read ${sourceGitUrl}`,
    run: async () => {
      if (fs.pathExistsSync(mirrorPath)) {
        log(`${mirrorPath} already exists, using it`)
        return null
      }
      return runGit(['clone', '--mirror', sourceGitUrl, mirrorPath])
    },
  },
  {
    name: 'fetch',
    hint: 'Check the source token and its permissions (npm run test:source)',
    run: () => runScript('fetch.js'),
  },
  {
    name: 'rewriteRefs',
    run: async () => {
      // rewriteRefs.js fails if it already ran, because its backup file exists
      if (fs.pathExistsSync(`${mirrorPath}/packed-refs.back`)) {
        log('Refs were already rewritten (packed-refs.back exists)')
        return null
      }
      return runScript('rewriteRefs.js')
    },
  },
  {
    name: 'size',
    hint: [
      'Shrink the history with BFG: follow "Optional: Rewrite history" in the README, including `npm run rewrite`.',
      'Then continue with: npm run migrate -- --size-ok',
      '(Use --size-ok without BFG to push anyway.)',
    ].join('\n'),
    run: async () => {
      const size = dirSize(mirrorPath)
      log(`${mirrorPath} is ${(size / 1024 / 1024).toFixed(1)} MB`)
      if (size > sizeLimit && !sizeOk) {
        return 'the repo is over 1 GB'
      }
      return null
    },
  },
  {
    name: 'push',
    hint: `Check that your SSH key can push to ${targetGitUrl}`,
    run: () => runGit(['-C', mirrorPath, 'push', '--mirror', targetGitUrl]),
  },
  {
    name: 'createBranches',
    hint: 'Branches that already exist are fine. Another failure usually means a PR\'s base commit is missing from the pushed history.',
    run: () => runScript('createBranches.js', stdout => {
      const failures = failuresAfter(stdout, 'Unable to create ref', /already exists/i)
      return failures.length ? `${failures.length} branches could not be created:\n${failures.join('\n')}` : null
    }),
  },
  {
    name: 'createIssues',
    hint: [
      'Issues and PRs already created are skipped on the next run.',
      'To skip one that cannot be created: create a placeholder issue in the target by hand,',
      `then set "issue" in ${statePath} to its number.`,
    ].join('\n'),
    run: async () => {
      // issue numbers only match the source if the target had none before
      if (!readJson(statePath, {}).issue) {
        const existing = await request({
          url: `${config.target.baseUrl}/${config.target.org}/${config.target.repo}/issues?state=all&per_page=1`,
          headers: targetHeaders,
          json: true,
        })
        if (existing.length) {
          return `the target already has issues or PRs (#${existing[0].number}), so issue numbers would not match the source. Use an empty target repo`
        }
      }
      return runScript('createIssues.js')
    },
  },
  {
    name: 'createComments',
    hint: 'Comments already created are skipped on the next run; only the failed ones are retried.',
    run: () => runScript('createComments.js', stdout => {
      const failures = (stdout.match(/^Could not create comment.*$/gm) || [])
      return failures.length ? `${failures.length} comments could not be created (messages above)` : null
    }),
  },
  {
    name: 'updateIssues',
    hint: 'Issues already updated are skipped on the next run.',
    run: () => runScript('updateIssues.js'),
  },
  {
    // "Failed to delete" is expected for closed issues that are not PRs (they have no branches), so it is not checked
    name: 'deleteBranches',
    run: () => runScript('deleteBranches.js'),
  },
  {
    name: 'createReleases',
    hint: 'On the next run, releases that already exist should be rejected as duplicates and ignored.',
    run: () => runScript('createReleases.js', stdout => {
      const failures = failuresAfter(stdout, 'Unable to create release', /already_exists/)
      return failures.length ? `${failures.length} releases could not be created:\n${failures.join('\n')}` : null
    }),
  },
]

const stop = (reason, hint) => {
  log('', `STOPPED: ${reason}`)
  if (hint) {
    log(hint)
  }
  log(`Log: ${path.resolve(logPath)}`)
  process.exitCode = 1
}

const main = async () => {
  fs.ensureDirSync(repo)
  log('', `=== ${new Date().toISOString()} migrate ${config.source.org}/${repo} -> ${config.target.org}/${config.target.repo}`)

  if (!fs.pathExistsSync(progressPath) && fs.pathExistsSync(statePath)) {
    return stop(
      `${statePath} is left over from an earlier run.`,
      `Delete it (or the whole ${repo} folder) to start a new migration.`
    )
  }
  const progress = readJson(progressPath, { done: [] })

  // access checks run every time; they are quick and tokens may have changed
  log('--- checks')
  const checks = [['test.js', 'source'], ['test.js', 'target']]
  if (config.imageRepo && config.imageRepo.repo) {
    checks.push(['imageRepoTest.js'])
  }
  for (const args of checks) {
    const { code } = await run(process.execPath, args)
    if (code !== 0) {
      return stop(`access check "node ${args.join(' ')}" failed`, 'Fix config.js or the token, then run npm run migrate again.')
    }
  }

  for (const step of steps) {
    if (progress.done.includes(step.name)) {
      log(`--- ${step.name}: already done, skipping`)
      continue
    }
    log(`--- ${step.name}`)
    const failure = await step.run()
    if (failure) {
      return stop(
        `step "${step.name}" failed: ${failure}`,
        `${step.hint ? `${step.hint}\n` : ''}Fix the cause, then run npm run migrate again. It continues at "${step.name}".`
      )
    }
    progress.done.push(step.name)
    fs.writeFileSync(progressPath, JSON.stringify(progress, null, '  '))
  }

  log('', 'Migration complete')
}

main().catch(err => stop(err.stack || String(err)))
