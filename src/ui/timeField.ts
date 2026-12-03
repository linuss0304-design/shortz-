import { store } from '../state';
import { fmtTime, parseTime } from '../core/format';
import { h, svgIcon, ICONS } from './dom';

/**
 * Tidskodsfält. Lagrar alltid källtid men visar:
 *  - 'output': tid i den färdiga Shorten (tar hänsyn till trim och slow-motion) – det tittaren ser
 *  - 'source': tid relativt klippstart i originalklippet
 * Knappen sätter värdet från spelhuvudet.
 */
export function timeField(
  label: string,
  get: () => number,
  set: (abs: number) => void,
  playhead: () => number,
  space: 'output' | 'source' = 'output',
) {
  const input = h('input', {
    type: 'text',
    inputmode: 'decimal',
    class: 'time-input',
    'aria-label': label,
    autocomplete: 'off',
    spellcheck: false,
  });
  const toShown = (abs: number) => (space === 'output' ? store.timeMap().toOutput(abs) : abs - store.get().trimStart);
  const fromShown = (v: number) => (space === 'output' ? store.timeMap().toSource(v) : v + store.get().trimStart);
  const sync = () => {
    if (document.activeElement !== input) input.value = fmtTime(toShown(get()));
  };
  input.addEventListener('change', () => {
    const v = parseTime(input.value);
    if (v !== null) set(fromShown(v));
    sync();
  });
  const btn = h(
    'button',
    { type: 'button', class: 'icon-btn', title: 'Sätt från spelhuvud', 'aria-label': `${label}: sätt från spelhuvud`, onclick: () => (set(playhead()), sync()) },
    svgIcon(ICONS.pin, 'w-4 h-4'),
  );
  sync();
  const el = h('div', { class: 'time-field' }, h('span', { class: 'time-label' }, label), input, btn);
  return { el, sync };
}
