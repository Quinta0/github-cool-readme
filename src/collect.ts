import type { Config } from './config.ts';
import { countable, repoKey } from './repos.ts';
import { GitHubError, fetchDataUri, fetchPackageDownloads, type Client } from './github.ts';
import type { ContributionWindow, PullRequest, PullRequestState, Repo, RepoCounts, Snapshot } from './types.ts';

// Commits, pull requests, issues, reviews and the calendar come from GitHub's contributions API,
// with the same rules as the contribution graph on your profile. It only includes private and
// organization work when the token has the read:user scope; without it that work is reported as
// an anonymous "restricted" count.

const REPO_FIELDS = `nameWithOwner isPrivate isFork stargazerCount owner { login __typename }`;
const LANGUAGES = `languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } }`;

export class ScopeError extends Error {}

/** The most actions whose users are counted: code search allows 10 searches a minute. */
const MAX_ACTIONS = 20;

interface RawRepo {
  nameWithOwner: string;
  isPrivate: boolean;
  isFork: boolean;
  stargazerCount: number;
  owner: { login: string; __typename: string; avatarUrl?: string };
  languages?: { edges: { size: number; node: { name: string; color: string | null } }[] };
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string;
}

interface ByRepo {
  contributions: { totalCount: number };
  repository: RawRepo | null;
}

const CONTRIBUTIONS_QUERY = `
query($login: String!, $from: DateTime!, $to: DateTime!, $calendar: Boolean!, $byRepo: Boolean!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      totalCommitContributions
      totalPullRequestContributions
      totalPullRequestReviewContributions
      totalIssueContributions
      restrictedContributionsCount
      contributionCalendar @include(if: $calendar) {
        weeks { contributionDays { date contributionCount } }
      }
      commitContributionsByRepository(maxRepositories: 100) @include(if: $byRepo) {
        contributions { totalCount } repository { ${REPO_FIELDS} ${LANGUAGES} }
      }
      pullRequestContributionsByRepository(maxRepositories: 100) @include(if: $byRepo) {
        contributions { totalCount } repository { ${REPO_FIELDS} }
      }
      pullRequestReviewContributionsByRepository(maxRepositories: 100) @include(if: $byRepo) {
        contributions { totalCount } repository { ${REPO_FIELDS} }
      }
      issueContributionsByRepository(maxRepositories: 100) @include(if: $byRepo) {
        contributions { totalCount } repository { ${REPO_FIELDS} }
      }
    }
  }
}`;

interface ContributionsResult {
  user: {
    contributionsCollection: {
      totalCommitContributions: number;
      totalPullRequestContributions: number;
      totalPullRequestReviewContributions: number;
      totalIssueContributions: number;
      restrictedContributionsCount: number;
      contributionCalendar?: { weeks: { contributionDays: { date: string; contributionCount: number }[] }[] };
      commitContributionsByRepository?: (ByRepo | null)[];
      pullRequestContributionsByRepository?: (ByRepo | null)[];
      pullRequestReviewContributionsByRepository?: (ByRepo | null)[];
      issueContributionsByRepository?: (ByRepo | null)[];
    };
  };
}

const DAY = 24 * 60 * 60 * 1000;

/** The last 365 days, today included. */
export function last12MonthsRange(now: Date): { from: Date; to: Date } {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { from: new Date(today - 364 * DAY), to: now };
}

/** One window per calendar year, from account creation until now. */
export function yearRanges(createdAt: Date, now: Date): { from: Date; to: Date }[] {
  const ranges = [];
  for (let year = createdAt.getUTCFullYear(); year <= now.getUTCFullYear(); year++) {
    const start = new Date(Date.UTC(year, 0, 1));
    const end = new Date(Date.UTC(year, 11, 31, 23, 59, 59));
    ranges.push({ from: start < createdAt ? createdAt : start, to: end > now ? now : end });
  }
  return ranges;
}

/**
 * Your commits in a repo in a window, from its history: the larger of that and what the
 * contributions API listed wins, and the window's total grows by the difference.
 */
export function addHistoryCommits(window: ContributionWindow, key: string, commits: number): number {
  const listed = window.byRepo[key]?.commits ?? 0;
  if (commits <= listed) return 0;
  (window.byRepo[key] ??= { commits: 0, pullRequests: 0, reviews: 0, issues: 0 }).commits = commits;
  window.totals.commits += commits - listed;
  return commits - listed;
}

async function inBatches<T, R>(items: T[], size: number, fn: (batch: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await fn(items.slice(i, i + size))));
  return out;
}

async function inParallel<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  return inBatches(items, size, (batch) => Promise.all(batch.map(fn)));
}

export async function collect(client: Client, config: Config, log: (msg: string) => void = () => {}): Promise<Snapshot> {
  const now = new Date();
  const repos: Record<string, Repo> = {};
  const avatarUrls: Record<string, string> = {};

  const repoRef = (key: string) => {
    const [owner, name] = repos[key].nameWithOwner.split('/');
    return `repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)})`;
  };
  const remember = (raw: RawRepo): string => {
    const key = raw.nameWithOwner.toLowerCase();
    const languages = raw.languages?.edges.map((e) => ({ name: e.node.name, color: e.node.color, size: e.size }));
    repos[key] = {
      nameWithOwner: raw.nameWithOwner,
      owner: raw.owner.login,
      ownerIsOrg: raw.owner.__typename === 'Organization',
      isPrivate: raw.isPrivate,
      isFork: raw.isFork,
      stars: raw.stargazerCount,
      languages: languages ?? repos[key]?.languages ?? [],
    };
    if (raw.owner.avatarUrl) avatarUrls[raw.owner.login.toLowerCase()] = raw.owner.avatarUrl;
    return key;
  };

  // Who.
  let login = config.user;
  const { viewer } = await client.query<{ viewer: { login: string } }>('query { viewer { login } }');
  const scopes = client.scopes();
  if (scopes && !scopes.includes('read:user') && !scopes.includes('user')) {
    throw new ScopeError(
      `the token lacks the "read:user" scope (it has: ${scopes.join(', ') || 'none'}). Without it GitHub hides your ` +
        'private and organization contributions. Add the scope to the token on GitHub (Settings > Developer settings > ' +
        'Tokens (classic)); the token value stays the same.',
    );
  }
  login ??= viewer.login;
  if (login.toLowerCase() !== viewer.login.toLowerCase()) {
    log(`note: the token belongs to ${viewer.login}, so only ${login}'s public work is visible`);
  }
  const { user } = await client.query<{
    user: { id: string; login: string; name: string | null; createdAt: string; organizations: { nodes: { login: string }[] } } | null;
  }>(`query($login: String!) { user(login: $login) { id login name createdAt organizations(first: 100) { nodes { login } } } }`, { login });
  if (!user) throw new Error(`GitHub user "${login}" not found`);
  login = user.login;
  const orgs = user.organizations.nodes.map((o) => o.login.toLowerCase());
  log(`User ${login}, member of ${orgs.length} organization(s), joined ${user.createdAt.slice(0, 10)}`);

  // Owned repos, for stars, and whether each has releases or is an action, for the downloads card.
  const ownedRepos: string[] = [];
  const withReleases: string[] = [];
  const actions: string[] = [];
  type OwnedRepo = RawRepo & { releases: { totalCount: number }; yml: { id: string } | null; yaml: { id: string } | null };
  for (let after: string | null = null; ; ) {
    const res: { user: { repositories: { pageInfo: PageInfo; nodes: OwnedRepo[] } } } = await client.query(
      `query($login: String!, $after: String) { user(login: $login) {
        repositories(first: 100, after: $after, ownerAffiliations: OWNER) { pageInfo { hasNextPage endCursor } nodes { ${REPO_FIELDS}
          releases { totalCount } yml: object(expression: "HEAD:action.yml") { id } yaml: object(expression: "HEAD:action.yaml") { id } } } } }`,
      { login, after },
    );
    for (const raw of res.user.repositories.nodes) {
      const key = remember(raw);
      ownedRepos.push(key);
      // Public ones only: the card would put a private repo's name on your profile.
      if (raw.isPrivate) continue;
      if (raw.releases.totalCount) withReleases.push(key);
      if (raw.yml || raw.yaml) actions.push(key);
    }
    if (!res.user.repositories.pageInfo.hasNextPage) break;
    after = res.user.repositories.pageInfo.endCursor;
  }

  // Contributions: the last 12 months, and every calendar year since you joined.
  let calendar: Snapshot['calendar'] = [];
  const fetchWindow = async (range: { from: Date; to: Date }, withCalendar: boolean): Promise<ContributionWindow> => {
    const vars = { login, from: range.from.toISOString(), to: range.to.toISOString(), calendar: withCalendar, byRepo: true };
    let res = await client.query<ContributionsResult>(CONTRIBUTIONS_QUERY, vars);
    // An org that blocks the token (e.g. classic tokens) makes GitHub null the whole user when the
    // per-repo lists reach its repos: then the window's totals alone, without which repos.
    if (!res.user) {
      log(`warning: ${range.from.getUTCFullYear()}: GitHub refused the per-repo contributions, counting totals only`);
      res = await client.query<ContributionsResult>(CONTRIBUTIONS_QUERY, { ...vars, byRepo: false });
    }
    if (!res.user) {
      throw new GitHubError(`no contributions for ${range.from.getUTCFullYear()}: ${client.warnings.join('; ') || 'GitHub returned no user'}`);
    }
    const c = res.user.contributionsCollection;
    const byRepo: Record<string, RepoCounts> = {};
    const add = (list: (ByRepo | null)[] = [], field: keyof RepoCounts) => {
      for (const item of list) {
        if (!item?.repository) continue;
        const key = remember(item.repository);
        byRepo[key] ??= { commits: 0, pullRequests: 0, reviews: 0, issues: 0 };
        byRepo[key][field] += item.contributions.totalCount;
      }
    };
    add(c.commitContributionsByRepository, 'commits');
    add(c.pullRequestContributionsByRepository, 'pullRequests');
    add(c.pullRequestReviewContributionsByRepository, 'reviews');
    add(c.issueContributionsByRepository, 'issues');
    if (c.contributionCalendar) {
      calendar = c.contributionCalendar.weeks
        .flatMap((w) => w.contributionDays)
        .map((d) => ({ date: d.date, count: d.contributionCount }));
    }
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      totals: {
        commits: c.totalCommitContributions,
        pullRequests: c.totalPullRequestContributions,
        reviews: c.totalPullRequestReviewContributions,
        issues: c.totalIssueContributions,
      },
      restricted: c.restrictedContributionsCount,
      byRepo,
    };
  };

  const last12 = last12MonthsRange(now);
  const last12Months = await fetchWindow(last12, true);
  const years = yearRanges(new Date(user.createdAt), now);
  log(`Fetching contributions for ${years.length} year(s)`);
  const allTime = await inParallel(years, 3, (range) => fetchWindow(range, false));
  const restricted = allTime.reduce((s, w) => s + w.restricted, 0);
  if (restricted) {
    log(`note: ${restricted} contributions are in repositories the token cannot see (e.g. ones you lost access to); they are not counted`);
  }

  // Every pull request you opened: the list is complete, unlike search.
  const pullRequests: PullRequest[] = [];
  for (let after: string | null = null; ; ) {
    const res: {
      user: {
        pullRequests: {
          pageInfo: PageInfo;
          nodes: ({ state: PullRequestState; createdAt: string; mergedAt: string | null; repository: RawRepo | null } | null)[];
        };
      };
    } = await client.query(
      `query($login: String!, $after: String) { user(login: $login) {
        pullRequests(first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
          pageInfo { hasNextPage endCursor }
          nodes { state createdAt mergedAt repository { ${REPO_FIELDS} owner { avatarUrl(size: 80) } } } } } }`,
      { login, after },
    );
    for (const n of res.user.pullRequests.nodes) {
      if (!n?.repository) continue;
      pullRequests.push({ repo: remember(n.repository), state: n.state, createdAt: n.createdAt, mergedAt: n.mergedAt });
    }
    if (!res.user.pullRequests.pageInfo.hasNextPage) break;
    after = res.user.pullRequests.pageInfo.endCursor;
  }
  log(`${pullRequests.length} pull requests`);

  // count: retroactive: commits again, from each repo's default branch. GitHub's graph credits a commit
  // only if its email was on your account when it was pushed, so commits made with an email you
  // added later are missing there; history matches every email on your account now. Repos: all you
  // own, collaborate on or reach through an organization, and every one seen above, but no forks (as
  // on GitHub) and none the count settings leave out. Restricted contributions stay out: those repos
  // can't be read. Per repo and window, the larger count wins.
  if (config.count.retroactive) {
    // Organization repos are listed only with both affiliations set.
    const affiliations = '[OWNER, COLLABORATOR, ORGANIZATION_MEMBER]';
    for (let after: string | null = null; ; ) {
      const res: { user: { repositories: { pageInfo: PageInfo; nodes: RawRepo[] } } } = await client.query(
        `query($login: String!, $after: String) { user(login: $login) {
          repositories(first: 100, after: $after, isFork: false, affiliations: ${affiliations}, ownerAffiliations: ${affiliations}) {
            pageInfo { hasNextPage endCursor } nodes { ${REPO_FIELDS} ${LANGUAGES} } } } }`,
        { login, after },
      );
      for (const raw of res.user.repositories.nodes) remember(raw);
      if (!res.user.repositories.pageInfo.hasNextPage) break;
      after = res.user.repositories.pageInfo.endCursor;
    }
    const scanned = Object.keys(repos).filter((k) => !repos[k].isFork && countable(repos[k], orgs, config.count));
    // First, per repo, how many commits its history holds in all: if no more than GitHub's graph
    // listed over all time, none were missed. Only the others are read commit by commit, to sort
    // their author dates into the windows, as GitHub's graph does.
    const warn = (key: string) => (err: unknown) =>
      log(`warning: could not count your commits in ${repos[key].nameWithOwner}: ${err instanceof Error ? err.message : String(err)}`);
    type Branches<T> = Record<string, { defaultBranchRef: { target: T } | null } | null>;
    const inHistory: Record<string, number> = {};
    const total = async (batch: string[]) => {
      const data = await client.query<Branches<{ history?: { totalCount: number } }>>(
        `query($id: ID!) {\n${batch.map((k, i) => `r${i}: ${repoRef(k)} { defaultBranchRef { target { ... on Commit { history(author: { id: $id }) { totalCount } } } } }`).join('\n')}\n}`,
        { id: user.id },
      );
      for (const [i, key] of batch.entries()) inHistory[key] = data[`r${i}`]?.defaultBranchRef?.target.history?.totalCount ?? 0;
    };
    const batches = await inBatches(scanned, 20, async (batch) => [batch]);
    // A big repo, searched for your commits, can make its whole batch fail: then one at a time,
    // and a repo that still fails keeps GitHub's count.
    await inParallel(batches, 4, (batch) =>
      total(batch).catch(async () => {
        for (const key of batch) await total([key]).catch(warn(key));
      }),
    );
    const listed = (key: string) => allTime.reduce((n, w) => n + (w.byRepo[key]?.commits ?? 0), 0);
    const missed = scanned.filter((k) => (inHistory[k] ?? 0) > listed(k));

    const windows = [last12Months, ...allTime].map((w) => ({ w, from: Date.parse(w.from), to: Date.parse(w.to) }));
    type History = { nodes: { authoredDate: string }[]; pageInfo: PageInfo };
    const history = (after: string | null) =>
      `defaultBranchRef { target { ... on Commit { history(first: 100, after: ${after ? JSON.stringify(after) : 'null'}, author: { id: $id }) {
        nodes { authoredDate } pageInfo { hasNextPage endCursor } } } } }`;
    let found = 0;
    for (const key of missed) {
      const dates: number[] = [];
      try {
        for (let after: string | null = null; ; ) {
          const data: Branches<{ history?: History }> = await client.query(`query($id: ID!) { r: ${repoRef(key)} { ${history(after)} } }`, {
            id: user.id,
          });
          const page = data.r?.defaultBranchRef?.target.history;
          if (!page) break;
          dates.push(...page.nodes.map((n) => Date.parse(n.authoredDate)));
          if (!page.pageInfo.hasNextPage) break;
          after = page.pageInfo.endCursor;
        }
      } catch (err) {
        warn(key)(err);
        continue;
      }
      for (const { w, from, to } of windows) {
        const added = addHistoryCommits(w, key, dates.filter((d) => d >= from && d <= to).length);
        if (w !== last12Months) found += added;
      }
    }
    log(`Retroactive: ${scanned.length} repo(s) checked, ${missed.length} read, ${found} commit(s) GitHub's graph missed`);
  }

  // Stars received in the last 12 months: stargazers newest first, until one is older than the window.
  const since = last12.from.toISOString();
  const recentStars: Record<string, number> = {};
  const starred = ownedRepos.filter((k) => !repos[k].isFork && repos[k].stars > 0);
  type Stargazers = { edges: { starredAt: string }[]; pageInfo: PageInfo };
  const stargazers = (after: string | null) =>
    `stargazers(first: 100, after: ${after ? JSON.stringify(after) : 'null'}, orderBy: { field: STARRED_AT, direction: DESC }) {
      edges { starredAt } pageInfo { hasNextPage endCursor } }`;
  await inBatches(starred, 20, async (batch) => {
    const data = await client.query<Record<string, { stargazers: Stargazers } | null>>(
      `query {\n${batch.map((k, i) => `r${i}: ${repoRef(k)} { ${stargazers(null)} }`).join('\n')}\n}`,
    );
    for (const [i, key] of batch.entries()) {
      let page = data[`r${i}`]?.stargazers;
      let count = 0;
      while (page) {
        const recent = page.edges.filter((e) => e.starredAt >= since);
        count += recent.length;
        if (recent.length < page.edges.length || !page.pageInfo.hasNextPage) break;
        const next: Record<string, { stargazers: Stargazers } | null> = await client.query(
          `query { r: ${repoRef(key)} { ${stargazers(page.pageInfo.endCursor)} } }`,
        );
        page = next.r?.stargazers;
      }
      if (count) recentStars[key] = count;
    }
    return [];
  });

  // Release downloads: every asset's count, added up. A count belongs to its asset, so a deleted
  // release takes its downloads with it.
  const downloads: Record<string, number> = {};
  type Assets = { nodes: { downloadCount: number }[]; pageInfo: PageInfo };
  type Releases = { nodes: { id: string; releaseAssets: Assets }[]; pageInfo: PageInfo };
  const assets = (after: string | null) =>
    `releaseAssets(first: 100, after: ${after ? JSON.stringify(after) : 'null'}) { nodes { downloadCount } pageInfo { hasNextPage endCursor } }`;
  const releases = (after: string | null) =>
    `releases(first: 50, after: ${after ? JSON.stringify(after) : 'null'}) { nodes { id ${assets(null)} } pageInfo { hasNextPage endCursor } }`;
  const sum = (a: Assets) => a.nodes.reduce((n, x) => n + x.downloadCount, 0);
  await inBatches(withReleases, 10, async (batch) => {
    const data = await client.query<Record<string, { releases: Releases } | null>>(
      `query {\n${batch.map((k, i) => `r${i}: ${repoRef(k)} { ${releases(null)} }`).join('\n')}\n}`,
    );
    for (const [i, key] of batch.entries()) {
      let page = data[`r${i}`]?.releases;
      let count = 0;
      while (page) {
        for (const release of page.nodes) {
          count += sum(release.releaseAssets);
          // More than 100 assets in a release: the rest, a page at a time.
          for (let more = release.releaseAssets; more.pageInfo.hasNextPage; ) {
            const next: { node: { releaseAssets: Assets } | null } = await client.query(
              `query($id: ID!) { node(id: $id) { ... on Release { ${assets(more.pageInfo.endCursor)} } } }`,
              { id: release.id },
            );
            if (!next.node) break;
            more = next.node.releaseAssets;
            count += sum(more);
          }
        }
        if (!page.pageInfo.hasNextPage) break;
        const next: Record<string, { releases: Releases } | null> = await client.query(
          `query { r: ${repoRef(key)} { ${releases(page.pageInfo.endCursor)} } }`,
        );
        page = next.r?.releases;
      }
      if (count) downloads[key] = count;
    }
    return [];
  });

  // Package downloads (container pulls among them), added to their repo's release downloads.
  // Public repos only, as the releases are.
  for (const [key, count] of Object.entries(await fetchPackageDownloads(login, log))) {
    if (repos[key] && !repos[key].isPrivate && ownedRepos.includes(key)) downloads[key] = (downloads[key] ?? 0) + count;
  }

  // Your actions' users: other people's repos whose workflows name them, from code search. It's
  // public repos only, and allows 10 searches a minute, so the most starred actions go first.
  const actionUsers: Record<string, number> = {};
  const searched = [...actions].sort((a, b) => repos[b].stars - repos[a].stars).slice(0, MAX_ACTIONS);
  if (actions.length > searched.length) log(`note: ${actions.length} actions; counting the users of the ${searched.length} most starred`);
  for (const key of searched) {
    const q = `"${repos[key].nameWithOwner}" path:.github/workflows -user:${login}`;
    try {
      const res = await client.rest<{ total_count: number }>(`/search/code?per_page=1&q=${encodeURIComponent(q)}`);
      if (res.total_count) actionUsers[key] = res.total_count;
    } catch (err) {
      // The card goes without it: the rest of the run is fine.
      log(`warning: could not count the users of ${repos[key].nameWithOwner}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (Object.keys(downloads).length || actions.length) {
    log(`Downloads: ${Object.keys(downloads).length} repo(s) with release or package downloads, ${Object.keys(actionUsers).length} action(s) in use`);
  }

  // Avatars of the owners most likely to be on the contributions card: the most starred, plus pins.
  const outside = [...new Set(pullRequests.map((p) => p.repo))].filter((k) => {
    const r = repos[k];
    return !r.isPrivate && r.owner.toLowerCase() !== login.toLowerCase() && !orgs.includes(r.owner.toLowerCase());
  });
  const wanted = new Set([
    ...outside.sort((a, b) => repos[b].stars - repos[a].stars).slice(0, config.cards.contributions.count + 10),
    ...config.cards.contributions.pin.map((p) => repoKey(p, login)),
  ]);
  const owners = [...new Set([...wanted].filter((r) => repos[r]).map((r) => repos[r].owner.toLowerCase()))];
  const avatars: Record<string, string> = {};
  await inParallel(owners, 6, async (owner) => {
    const url = avatarUrls[owner];
    const uri = url ? await fetchDataUri(url) : null;
    if (uri) avatars[owner] = uri;
  });

  for (const w of client.warnings) log(`warning: ${w}`);

  return {
    version: 6,
    generatedAt: now.toISOString(),
    user: { login, name: user.name, createdAt: user.createdAt },
    orgs,
    repos,
    ownedRepos,
    recentStars,
    downloads,
    actionUsers,
    last12Months,
    allTime,
    calendar,
    pullRequests,
    avatars,
  };
}
