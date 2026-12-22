/**
 * Sample Workspace notes for the dev seed (#550). seed-workspace.js runs this
 * after the tasks; it lives in its own file so the tests can drive it with a
 * stubbed API, without seed-workspace.js starting a real run on import.
 *
 * Same rules as the tasks: added through the API, a note whose title is
 * already there is skipped, and everything is read back afterwards.
 */

// Bodies are Markdown, so the preview shows headings, lists, a task list,
// links, code and a table. pinned notes are pinned the way the Notes page does it.
export const NOTES = [
  {
    title: 'Server cheat sheet',
    pinned: true,
    tags: ['server', 'reference'],
    body_md: `# Server cheat sheet

Things I look up every time I SSH into \`ak-home-server\`.

## Containers

\`\`\`bash
docker compose ps
docker compose logs -f backend --since 10m
docker compose restart nginx
\`\`\`

## Where things live

| What | Where |
|---|---|
| Dev checkout | \`~/MyPortfolioSite-dev\` |
| Prod checkout | \`~/MyPortfolioSite\` |
| Backups | \`~/backups/prod\` |

Check disk space with \`df -h\` before a big deploy.
`,
  },
  {
    title: 'Monthly home admin',
    pinned: true,
    tags: ['home'],
    body_md: `## Every month

- [x] Submit the meter readings
- [x] Check the bank statement for odd direct debits
- [ ] Test the smoke alarms
- [ ] Top up the water softener salt
- [ ] Clear the gutters if it's autumn
`,
  },
  {
    title: 'Ideas for the site',
    tags: ['site'],
    body_md: `## Maybe one day

1. A photo map for each trip, not just one big map
2. Dark mode toggle in the header
3. An RSS feed for the blog

Look at how other people do reading lists, for example [the GitHub profile README](https://github.com/AndyRKeys).
`,
  },
  {
    title: 'How I test a backup restore',
    tags: ['server'],
    body_md: `# How I test a backup restore

A backup I've never restored is only a hope. Once a month I restore last night's
dump into a throwaway database and check it looks right.

## 1. Find the latest dump

\`\`\`bash
ls -lt ~/backups/prod | head -5
\`\`\`

## 2. Restore it somewhere safe

Never into \`portfolio_prod\`. Start a throwaway PostgreSQL container instead:

\`\`\`bash
docker run -d --name restore-test -e POSTGRES_PASSWORD=test postgres:16-alpine
gunzip -c ~/backups/prod/latest.sql.gz | docker exec -i restore-test psql -U postgres
\`\`\`

## 3. Check it

- The row counts look about right
- The newest post is the one I remember writing
- Uploads archive opens and has photos in it

| Table | Rows last time |
|---|---|
| posts | 40 |
| post_media | 210 |
| workspace_tasks | 25 |

## 4. Tidy up

\`\`\`bash
docker rm -f restore-test
\`\`\`

Then tick off *Check last night's backup restores* on the Tasks page.

## If it fails

- Write down what happened in a new note, with the error
- Check the cron log for \`[db-backup] ERROR\`
- Take a fresh backup by hand before changing anything
`,
  },
  {
    title: 'Car and house renewal dates',
    tags: ['home'],
    body_md: `## Renewals

| Thing | Renews | Notes |
|---|---|---|
| Car insurance | March | Get three quotes first |
| MOT | June | Book two weeks ahead |
| Home insurance | September | Check the contents cover |
| Broadband | November | Contract ends, ask for a better deal |
`,
  },
  {
    title: 'Reading list',
    tags: ['reference'],
    body_md: `## To read

- [PostgreSQL release notes](https://www.postgresql.org/docs/release/) before upgrading
- [The Docker Compose docs](https://docs.docker.com/compose/) on health checks
- *Designing Data-Intensive Applications*, chapter 3 again
`,
  },
];

const lower = names => names.map(n => n.toLowerCase()).sort().join(',');

/**
 * Adds the sample notes that aren't there yet, then reads them back.
 * call(method, path, body) is seed-workspace.js's API helper; log prints a line.
 * Returns { added, skipped, failed, wrong }; anything non-zero in failed or wrong is a failed seed.
 */
export async function seedNotes(call, log = console.log) {
  let before;
  try {
    before = new Set((await call('GET', '/notes')).map(n => n.title));
  } catch (err) {
    log(`  [FAIL] Couldn't list the existing notes — ${err.message}`);
    log('[seed:workspace] notes added=0 skipped=0 failed=1 check=failed');
    return { added: 0, skipped: 0, failed: 1, wrong: 0 };
  }

  let added = 0, skipped = 0, failed = 0;
  for (const { title, body_md, tags, pinned } of NOTES) {
    if (before.has(title)) { skipped++; continue; }
    try {
      const note = await call('POST', '/notes', { title, body_md, tags });
      if (pinned) await call('PATCH', `/notes/${note.id}`, { pinned: true });
      log(`  [OK]   Note: ${title}`);
      added++;
    } catch (err) {
      log(`  [FAIL] Note: ${title} — ${err.message}`);
      failed++;
    }
  }

  // Each sample note once. Pinned state and tags are checked only on the ones
  // added now, so a sample the owner has since edited doesn't fail a re-run.
  let wrong = 0;
  try {
    const now = await call('GET', '/notes');
    for (const { title, tags, pinned = false } of NOTES) {
      const found = now.filter(n => n.title === title);
      if (found.length !== 1) {
        log(`  [FAIL] Note "${title}" is there ${found.length} times, expected once`);
        wrong++;
      } else if (!before.has(title) && found[0].pinned !== pinned) {
        log(`  [FAIL] Note "${title}" is ${found[0].pinned ? 'pinned' : 'not pinned'}, expected ${pinned ? 'pinned' : 'not pinned'}`);
        wrong++;
      } else if (!before.has(title) && lower(found[0].tags.map(t => t.name)) !== lower(tags)) {
        log(`  [FAIL] Note "${title}" has tags [${found[0].tags.map(t => t.name).join(', ')}], expected [${tags.join(', ')}]`);
        wrong++;
      }
    }
  } catch (err) {
    log(`  [FAIL] Couldn't read the notes back — ${err.message}`);
    wrong = NOTES.length;
  }

  log(`[seed:workspace] notes added=${added} skipped=${skipped} failed=${failed} check=${failed || wrong ? 'failed' : 'ok'}`);
  return { added, skipped, failed, wrong };
}
