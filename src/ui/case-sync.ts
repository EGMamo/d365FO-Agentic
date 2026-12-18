import { createHash, randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { TestCaseFileError, TestCaseFiles, validateDraft } from '../testing/store.js';
import type { AzureDevOpsClient } from '../devops/client.js';
import type { Content } from '../devops/authoring.js';
import { atomicWrite } from '../utils/atomic.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const content = ({title, steps}: Content): Content => ({title, steps});
/** `local` is the linked file's identity on disk. Links saved before it existed have none. */
type Link = { destination: string; plan: string; suite: string; id: string; rev: number; base: string; local?: string };
type Request = Record<string, unknown>;
type Client = Pick<AzureDevOpsClient, 'destination' | 'reviewCase' | 'saveCase' | 'attachCase'>;

function numeric(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new TestCaseFileError('Enter numeric plan, suite and case IDs.');
  return value;
}

/** One outstanding preview per app. Confirmation is single-use and bound to both copies. */
export class CaseSync {
  private preview?: { token: string; digest: string; expires: number };
  /** With `profiles`, saves made through `files` keep their Azure links. */
  constructor(private home: string, private files: TestCaseFiles, profiles?: () => Promise<readonly string[]>) {
    if (profiles) files.onReplace = async (dir, file, before) => this.rebind(dir, file, await profiles(), before);
  }

  private linkFile(profile: unknown, key: string, file: string): string {
    return join(this.home, 'case-link-' + hash([profile, key, file]) + '.json');
  }

  /** Canonical key plus the older folder spellings a link may still be stored under. */
  private mappingFiles(profile: unknown, dir: string, file: string): { primary: string; legacy: string[] } {
    const canonicalDir = this.files.resolveDir(dir);
    const primary = this.linkFile(profile, canonicalDir, file);
    const rel = this.files.relativeDir(canonicalDir);
    const relOrDot = rel || '.';
    const candidates = [normalize(dir), rel, relOrDot, relOrDot + sep].filter(Boolean);
    const legacy = [...new Set(candidates.map((key) => this.linkFile(profile, key, file)))].filter((path) => path !== primary);
    return { primary, legacy };
  }

  /** Drop Azure links for a deleted local file, including older folder spellings. Other files are left alone. */
  async forget(dir: string, file: string, profiles: readonly string[]): Promise<void> {
    const paths = new Set<string>();
    for (const profile of profiles) {
      if (!profile) continue;
      const mapped = this.mappingFiles(profile, dir, file);
      paths.add(mapped.primary);
      for (const path of mapped.legacy) paths.add(path);
    }
    await Promise.all([...paths].map(async (path) => {
      try { await unlink(path); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }));
  }

  /**
   * After the app saves a linked file, keep its links pointing at the new copy. Only links bound to the copy that
   * was just replaced (`before`) move along, so a file recreated outside the app stays unlinked.
   */
  async rebind(dir: string, file: string, profiles: readonly string[], before: string | undefined): Promise<void> {
    const local = await this.files.identity(dir, file);
    if (!local || !before || local === before) return;
    for (const profile of profiles) {
      if (!profile) continue;
      const { primary, legacy } = this.mappingFiles(profile, dir, file);
      for (const path of [primary, ...legacy]) {
        let link: Link;
        try { link = JSON.parse(await readFile(path, 'utf8')); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw e;
        }
        if (link.local !== undefined && link.local !== before) break;
        await atomicWrite(primary, JSON.stringify({ ...link, local }));
        if (path !== primary) await unlink(path).catch(() => {});
        break;
      }
    }
  }

  async handle(client: Client, body: Request) {
    const { destination } = client;
    const profile = body.profileId;
    const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
    const file = typeof body.file === 'string' ? body.file : '';
    const mapped = file ? this.mappingFiles(profile, dir, file) : undefined;
    const loaded = file ? await this.files.readWithRaw(dir, file) : undefined;
    const original = loaded?.draft;
    const originalRaw = loaded?.raw;
    if (original && body.direction === 'pull') {
      const known = new Set(['id', 'title', 'steps', 'tags', 'priority', 'module', 'area', 'legalEntity', 'preconditions']);
      if (Object.keys(original).some(k => !known.has(k)) || original.steps.some(s => Object.keys(s).some(k => !['index', 'action', 'expected'].includes(k)))) {
        throw new TestCaseFileError('This file contains custom fields. Import a separate copy to preserve them.');
      }
    }
    const local = original && validateDraft(original);
    let link: Link | undefined;
    let legacyLinkPath: string | undefined;
    let replaced: string | undefined;
    if (file && mapped) {
      try { link = JSON.parse(await readFile(mapped.primary, 'utf8')); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        for (const candidate of mapped.legacy) {
          try {
            link = JSON.parse(await readFile(candidate, 'utf8'));
            legacyLinkPath = candidate;
            break;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
        }
      }
      // A file deleted and recreated outside the app must not inherit the old Azure case in either direction.
      if (link?.local !== undefined && link.local !== await this.files.identity(dir, file)) {
        replaced = link.id;
        link = undefined;
      }
      if (link && link.destination !== destination) throw new TestCaseFileError('The linked Azure project changed. Restore the original project before syncing.', 409);
      if (!link && !body.plan) return { needsTarget: true, replaced };
    }
    const plan = numeric(link?.plan ?? body.plan);
    const suite = numeric(link?.suite ?? body.suite);
    const id = link?.id ?? (!file && body.id ? numeric(body.id) : undefined);
    const remote = await client.reviewCase(plan, suite, id);
    if (id && !remote) throw new TestCaseFileError('Case unavailable.', 409);
    if (remote && !file && remote.rev !== body.rev) throw new TestCaseFileError('Azure changed. Reload the suite before continuing.', 409);
    const pull = body.direction === 'pull';
    if (pull && !remote) throw new TestCaseFileError('Choose an existing Azure case to import.');
    const remoteDraft = body.draft && typeof body.draft === 'object' && !Array.isArray(body.draft)
      ? { ...(body.draft as Record<string, unknown>), id: id ? 'ADO-' + id : 'ADO-NEW' }
      : body.draft;
    const draft = pull ? validateDraft({ ...local, ...content(remote!), id: local?.id ?? 'ADO-' + id })
      : local ?? validateDraft(remoteDraft);
    const changed = link && local && hash(content(local)) !== link.base;
    const newer = link && remote?.rev !== link.rev;
    const status = !link ? 'Unlinked' : newer ? changed ? 'Conflict' : 'Azure changes' : changed ? 'Local changes' : 'Synced';
    const view = { destination, plan, suite, id, status, rev: remote?.rev, local: local && content(local),
      azure: remote && content(remote), proposed: content(draft), pull, dir, file, replaced };
    const digest = hash([profile, view, original, originalRaw, link]);
    if (!body.token) {
      const token = randomUUID();
      this.preview = { token, digest, expires: Date.now() + 300_000 };
      return { ...view, token };
    }
    const pending = this.preview;
    this.preview = undefined;
    if (!pending || pending.token !== body.token || pending.digest !== digest || pending.expires < Date.now())
      throw new TestCaseFileError('Preview expired or a copy changed. Review both versions again.', 409);

    let savedFile = file;
    let item = remote && { id: remote.id, rev: remote.rev };
    if (pull) {
      savedFile = (await this.files.save(dir, draft, file || undefined, file ? { expectedRaw: originalRaw } : undefined)).file;
    } else if (!remote || hash(content(remote)) !== hash(content(draft))) {
      try { item = await client.saveCase(draft, remote); }
      catch (e) {
        if (remote || /^Azure DevOps (4\d\d |refused)/.test((e as Error).message)) throw e;
        throw new TestCaseFileError('Creation was not confirmed. Check Azure work items by title before trying again to avoid creating a duplicate.', 409);
      }
    }
    if (!item) throw new TestCaseFileError('Missing Azure case ID.');
    if (savedFile) {
      const next: Link = { destination, plan, suite, ...item, base: hash(content(draft)), local: await this.files.identity(dir, savedFile) };
      try { await atomicWrite(this.mappingFiles(profile, dir, savedFile).primary, JSON.stringify(next)); }
      catch { throw new TestCaseFileError('Case ' + item.id + ' was saved but the local link failed. Check both copies before retrying.', 409); }
      if (legacyLinkPath) await unlink(legacyLinkPath).catch(() => {});
    }
    if (!remote) {
      try { await client.attachCase(plan, suite, item.id); }
      catch { throw new TestCaseFileError('Created Azure case ' + item.id + '. Check membership and add that existing ID to the suite in Azure DevOps. Do not create it again.', 409); }
    }
    return { ...item, file: savedFile };
  }
}
