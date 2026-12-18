import type { Config } from './config.ts';
import type { Repo } from './types.ts';

/** "repo" means a repo of the user; "owner/repo" is taken as is. Lowercased for matching. */
export function repoKey(ref: string, login: string): string {
  const name = ref.includes('/') ? ref : `${login}/${ref}`;
  return name.toLowerCase();
}

/** Whether the count settings let a repo's work count: private ones, and those of your organizations, can be left out. */
export function countable(repo: Repo, orgs: string[], count: Config['count']): boolean {
  if (!count.private && repo.isPrivate) return false;
  return count.orgs || !repo.ownerIsOrg || !orgs.includes(repo.owner.toLowerCase());
}
