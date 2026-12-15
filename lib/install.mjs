import { stableNode } from './schedule.mjs';
// Installing the skill: one canonical copy in ~/.toa, linked (or copied) into each chosen agent's skills folder,
// plus a self-contained runtime (~/.toa/runtime) and launcher (~/.toa/bin/toa-skill) for scheduled runs.
import { mkdirSync, cpSync, existsSync, symlinkSync, unlinkSync, rmSync, lstatSync, writeFileSync, readFileSync, chmodSync, readlinkSync, readdirSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toaDir, expandHome, DEFAULT_HOST } from './config.mjs';
import { agentById, homes } from './agents.mjs';

export const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SKILL_NAME = 'toa';

// Check before updating the canonical copy. A same-named folder, edited copy or foreign link is the user's.
function installedSkill(target, canonical) {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) return resolve(dirname(target), readlinkSync(target)) === resolve(canonical) ? 'link' : 'foreign';
  if (!st.isDirectory() || !existsSync(canonical)) return 'foreign';
  const files = readdirSync(canonical);
  if (!files.includes('SKILL.md') || readdirSync(target).length !== files.length) return 'foreign';
  return files.every((name) => {
    const a = join(target, name), b = join(canonical, name);
    const copy = lstatSync(a, { throwIfNoEntry: false }), original = lstatSync(b);
    return copy?.isFile() && original.isFile() && copy.size === original.size && readFileSync(a).equals(readFileSync(b));
  }) ? 'copy' : 'foreign';
}

/** Plan the writes (for dry runs and the summary). */
export function planInstall(agentIds, { env = process.env, copy = false, host = DEFAULT_HOST } = {}) {
  const dir = toaDir(env);
  const canonical = join(dir, 'skill');
  const steps = [{ op: 'copy', from: join(PKG_ROOT, 'skill'), to: canonical, what: 'skill (canonical copy)', host },
    { op: 'copy', from: PKG_ROOT, to: join(dir, 'runtime'), what: 'runtime for scheduled runs' },
    // `toa` is the command; `toa-skill` stays as an alias so schedules and status lines from older installs keep working.
    { op: 'write', to: join(dir, 'bin', process.platform === 'win32' ? 'toa.cmd' : 'toa'), what: 'launcher' },
    { op: 'write', to: join(dir, 'bin', process.platform === 'win32' ? 'toa-skill.cmd' : 'toa-skill'), what: 'launcher (alias)' }];
  const seen = new Set();
  const h = homes(env);
  const agents = agentIds.map(agentById).filter(Boolean);
  // Grok's terminal also reads ~/.agents/skills. Reuse it for Codex/Cline in either selection order.
  const shared = join(h.home, '.agents', 'skills', SKILL_NAME);
  const sharing = agents.some((a) => a.id !== 'grok-build' && join(a.skills(h), SKILL_NAME) === shared);
  const sharedSkill = sharing || agentIds.includes('grok-build') ? installedSkill(shared, canonical) : null;
  const native = join(h.grok, 'skills', SKILL_NAME);
  const nativeSkill = sharing || agentIds.includes('grok-build') ? installedSkill(native, canonical) : null;
  for (const a of agents) {
    const id = a.id;
    const useShared = id === 'grok-build' && (sharing || sharedSkill);
    const target = useShared ? shared : join(a.skills(h), SKILL_NAME);
    if (useShared && native !== shared && nativeSkill && nativeSkill !== 'link') {
      steps.push({ op: 'skip', agent: id, to: native, what: a.name, skipped: 'Resolve the existing Grok folder before sharing this skill' });
      continue;
    }
    const existing = target === shared ? sharedSkill : id === 'grok-build' ? nativeSkill : null;
    if (existing === 'foreign') {
      steps.push({ op: 'skip', agent: id, to: target, what: a.name, skipped: `${target} is not managed by TOA; left it alone` });
      continue;
    }
    if (seen.has(target) || (useShared && (sharing || existing === 'link'))) {
      steps.push({ op: 'shared', agent: id, to: target, what: `${a.name} (shares this folder)` });
      continue;
    }
    seen.add(target);
    steps.push({ op: copy || existing === 'copy' || process.platform === 'win32' ? 'copy' : 'link', agent: id, from: canonical, to: target, what: a.name });
  }
  if (native !== shared && nativeSkill === 'link' && sharedSkill !== 'foreign' && (sharing || sharedSkill))
    steps.push({ op: 'unlink', from: canonical, shared, to: native, what: 'duplicate Grok skill link' });
  return steps;
}

export function applyInstall(steps, { dryRun = false } = {}) {
  const done = [];
  for (const s of steps) {
    if (dryRun || s.op === 'shared' || s.skipped) { done.push({ ...s, dryRun }); continue; }
    if (s.op === 'unlink') {
      // Only migrate a link we own after the shared replacement is readable.
      if (installedSkill(s.to, s.from) === 'link' && ['link', 'copy'].includes(installedSkill(s.shared, s.from)) &&
          existsSync(join(s.shared, 'SKILL.md')) &&
          realpathSync(dirname(s.to)) !== realpathSync(dirname(s.shared))) unlinkSync(s.to);
    } else if (s.op === 'copy') {
      if (s.from === PKG_ROOT) {
        rmSync(s.to, { recursive: true, force: true });
        mkdirSync(s.to, { recursive: true });
        for (const part of ['bin', 'lib', 'skill', 'package.json']) if (existsSync(join(PKG_ROOT, part))) cpSync(join(PKG_ROOT, part), join(s.to, part), { recursive: true });
      } else {
        if (lstatSync(s.to, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(s.to);
        mkdirSync(dirname(s.to), { recursive: true });
        cpSync(s.from, s.to, { recursive: true, force: true });
        if (s.host) for (const f of ['SKILL.md', 'config.example.json', 'install.sh']) {
          const fp = join(s.to, f);
          if (existsSync(fp)) writeFileSync(fp, readFileSync(fp, 'utf8').replaceAll('{{TOA_HOST}}', s.host.replace(/\/$/, '')).replaceAll(DEFAULT_HOST, s.host.replace(/\/$/, '')));
        }
      }
    } else if (s.op === 'link') {
      mkdirSync(dirname(s.to), { recursive: true });
      if (existsSync(s.to) || isDanglingLink(s.to)) {
        const st = lstatSync(s.to);
        if (st.isSymbolicLink()) unlinkSync(s.to);
        else { done.push({ ...s, skipped: `${s.to} exists and is not a TOA link; left it alone` }); continue; }
      }
      symlinkSync(s.from, s.to, 'dir');
    } else if (s.op === 'write') {
      mkdirSync(dirname(s.to), { recursive: true });
      const runtime = join(dirname(dirname(s.to)), 'runtime', 'bin', 'toa-skill.mjs');
      if (process.platform === 'win32') writeFileSync(s.to, `@echo off\r\n"${process.execPath}" "${runtime}" %*\r\n`);
      else { writeFileSync(s.to, `#!/bin/sh\n# TOA launcher: runs the installed runtime with a stable Node path.\nexec "${stableNode()}" "${runtime}" "$@"\n`); chmodSync(s.to, 0o755); }
    }
    done.push(s);
  }
  return done;
}

function isDanglingLink(p) { try { readlinkSync(p); return true; } catch { return false; } }

/** Remove TOA from agent folders (only links/copies we made) and the scheduled job is handled by schedule.mjs. */
export function uninstallSteps(agentIds, { env = process.env } = {}) {
  const h = homes(env);
  const shared = join(h.home, '.agents', 'skills', SKILL_NAME);
  return agentIds.map(agentById).filter(Boolean).map((a) => ({ op: 'remove', agent: a.id, to: join(a.skills(h), SKILL_NAME) }))
    .filter((s) => {
      if (s.agent === 'grok-build' || s.to === shared) {
        return ['link', 'copy'].includes(installedSkill(s.to, join(toaDir(env), 'skill')));
      }
      return true;
    });
}

// ---- Claude Code status line hook (usage snapshots) -----------------------------------------------
export const claudeSettingsPath = (agentEnv = {}, env = process.env) => join(expandHome(agentEnv.CLAUDE_CONFIG_DIR || '', env) || homes(env).claude, 'settings.json');

/** Wrap the user's status line so Claude Code's rate_limits get recorded; the previous command keeps rendering. */
export function planStatusline(name, agentEnv = {}, { env = process.env } = {}) {
  const p = claudeSettingsPath(agentEnv, env);
  let settings = {};
  try { settings = JSON.parse(readFileSync(p, 'utf8')); } catch {}
  const prev = settings.statusLine?.command || '';
  if (/toa(-skill)? statusline/.test(prev)) return { path: p, already: true };
  const launcher = join(toaDir(env), 'bin', 'toa');
  const command = `${launcher} statusline --name ${name}${prev ? ` --chain ${JSON.stringify(prev)}` : ''}`;
  return { path: p, settings: { ...settings, statusLine: { ...(settings.statusLine || {}), type: 'command', command } }, previous: prev || null };
}
export function applyStatusline(plan, { dryRun = false } = {}) {
  if (dryRun || plan.already) return plan;
  mkdirSync(dirname(plan.path), { recursive: true });
  if (existsSync(plan.path)) cpSync(plan.path, `${plan.path}.toa-backup`);
  writeFileSync(plan.path, JSON.stringify(plan.settings, null, 2) + '\n');
  return plan;
}
