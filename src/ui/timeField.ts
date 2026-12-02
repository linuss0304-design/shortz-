import { store } from '../state';
import { fmtTime, parseTime } from '../core/format';
import { h, svgIcon, ICONS } from './dom';

/**
 * Tidskodsfält som visar tid relativt klippets start (det tittaren ser i sin Short),
 * men lagrar källtid. Knappen sätter värdet från spelhuvudet.
 */
export function timeField(label: string, get: () => number, set: (abs: number) => void, playhead: () => number) {
  const input = h('input', {
    type: 'text',
    inputmode: 'decimal',
    class: 'time-input',
    'aria-label': label,
    autocomplete: 'off',
    spellcheck: false,
  });
  const sync = () => {
    if (document.activeElement !== input) input.value = fmtTime(get() - store.get().trimStart);
  };
  input.addEventListener('change', () => {
    const v = parseTime(input.value);
    if (v !== null) set(v + store.get().trimStart);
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
