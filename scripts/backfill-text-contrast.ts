/**
 * Targeted color-only backfill — recolors UNREADABLE text in already-generated
 * classroom JSON files, WITHOUT touching geometry/layout.
 *
 * Unlike refit-classrooms.ts (which re-runs the full layout-fit pass), this only
 * applies the contrast guard: text whose color has < 3:1 contrast against its
 * effective background (a dark card it sits on, or the slide canvas background)
 * is recolored to a readable tone. Everything else — positions, sizes, content,
 * readable colors — is left byte-for-byte unchanged.
 *
 * Usage:
 *   tsx scripts/backfill-text-contrast.ts [--write] <path1.json> [<path2.json> ...]
 *
 * Without --write it's a DRY RUN (reports what would change, writes nothing).
 * With --write each changed file is backed up to <path>.bak before rewriting.
 */
import { readFileSync, writeFileSync } from 'fs';
import { recolorLowContrastText } from '../lib/generation/slide-layout-fit';
import type { PPTElement } from '../lib/types/slides';

interface SceneCanvas {
  elements?: unknown[];
  background?: {
    type?: string;
    color?: string;
    gradient?: { colors?: Array<{ color?: string }> };
  };
}
interface Scene {
  id: string;
  type: string;
  title?: string;
  content?: { canvas?: SceneCanvas };
}
interface Classroom {
  scenes?: Scene[];
  [k: string]: unknown;
}

function canvasBgColor(canvas: SceneCanvas): string {
  const bg = canvas.background;
  if (bg?.type === 'solid' && bg.color) return bg.color;
  if (bg?.type === 'gradient') return bg.gradient?.colors?.[0]?.color ?? '#ffffff';
  return '#ffffff';
}

function backfillFile(path: string, write: boolean): { fixes: number; scenes: string[] } {
  const raw = readFileSync(path, 'utf8');
  const cls: Classroom = JSON.parse(raw);
  let totalFixes = 0;
  const touchedScenes: string[] = [];

  for (const scene of cls.scenes ?? []) {
    const canvas = scene.content?.canvas;
    if (!canvas || !Array.isArray(canvas.elements) || canvas.elements.length === 0) continue;

    // Mutates defaultColor / inline `color:` in place; returns # of elements changed.
    const fixes = recolorLowContrastText(canvas.elements as PPTElement[], canvasBgColor(canvas));
    if (fixes > 0) {
      totalFixes += fixes;
      touchedScenes.push(`${scene.title ?? scene.id} (${fixes})`);
    }
  }

  if (totalFixes > 0 && write) {
    writeFileSync(path + '.bak', raw, 'utf8');
    // Re-serialize from the original parsed object: only color fields changed.
    writeFileSync(path, JSON.stringify(cls, null, 2) + '\n', 'utf8');
  }
  return { fixes: totalFixes, scenes: touchedScenes };
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const paths = args.filter((a) => a !== '--write');
  if (paths.length === 0) {
    console.error('usage: backfill-text-contrast.ts [--write] <path.json> [...]');
    process.exit(1);
  }
  console.log(write ? '== WRITE mode ==' : '== DRY RUN (use --write to apply) ==');
  let grand = 0;
  for (const p of paths) {
    try {
      const { fixes, scenes } = backfillFile(p, write);
      grand += fixes;
      console.log(`[${fixes > 0 ? (write ? 'fixed' : 'would-fix') : 'no-op'}] ${p}  (${fixes} text elements)`);
      for (const s of scenes) console.log(`    scene: ${s}`);
    } catch (err) {
      console.error(`[error] ${p}: ${err instanceof Error ? err.message : err}`);
      process.exitCode = 1;
    }
  }
  console.log(`\nTotal: ${grand} text element(s) ${write ? 'recolored' : 'would be recolored'} across ${paths.length} file(s).`);
}

main();
