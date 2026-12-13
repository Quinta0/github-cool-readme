// The cards in the project page's montage, site/montage/cards/, drawn again from the saved data
// (npm run dev first), with the README examples' settings, like npm run examples:
//   npm run montage                     every card the montage has, redrawn
//   npm run montage -- floating-cyber-weekly-dark ...   and these too, for a montage that shows new ones
// A card is <style>-<color>-<card>-<light|dark>. The montage logs the name of any card it lacks.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { compute } from '../src/compute.ts';
import { CARDS, COLORS, STYLES, parseConfig } from '../src/config.ts';
import { renderAll } from '../src/render/index.ts';
import type { Snapshot } from '../src/types.ts';

const DIR = 'site/montage/cards';
const snapshot: Snapshot = JSON.parse(readFileSync('.cache/snapshot.json', 'utf8'));
const base = parse(readFileSync('examples/cool-readme.yml', 'utf8'));
delete base.cards.summary;

// The about card as in the examples (scripts/examples.ts). The dot font has no accents.
const about = (style: string) => ({
  headline: "Hi, I'm *Pedro*",
  lines: [
    "I'm a software architect with 20+ years of experience.",
    'Cloud infra, CI/CD and backend, mostly *Java*.',
    'Porting classic games natively, with extras.',
    'I fly airplanes and go wild camping offroad.',
    'I also race go-karts competitively.',
  ],
  facts: { 'Based in': style === 'classic' ? 'Santarém' : 'Santarem', Currently: 'Diving into emulators' },
});

const wanted = new Set([...readdirSync(DIR).filter((f) => f.endsWith('.svg')).map((f) => f.slice(0, -4)), ...process.argv.slice(2)]);
const done = new Set<string>();
for (const style of STYLES) {
  for (const color of COLORS) {
    const prefix = `${style}-${color}-`;
    const mine = [...wanted].filter((n) => n.startsWith(prefix));
    if (!mine.length) continue;
    const config = parseConfig(stringify({ ...base, show: [...CARDS], look: { style, color }, cards: { ...base.cards, about: about(style) } }));
    const files = renderAll(compute(snapshot, config), config);
    for (const name of mine) {
      const svg = files[`${name.slice(prefix.length)}.svg`];
      if (!svg) continue;
      writeFileSync(`${DIR}/${name}.svg`, svg);
      done.add(name);
    }
  }
}
const unknown = [...wanted].filter((n) => !done.has(n));
if (unknown.length) {
  console.error(`Not a card: ${unknown.join(', ')} (it's <style>-<color>-<card>-<light|dark>)`);
  process.exitCode = 1;
}
console.log(`Wrote ${done.size} cards to ${DIR}/`);
