// Shared by the browser and the Node server so the lane config has one source of truth.

export const LANES = Object.freeze([
  Object.freeze({
    id: 'left',
    side: 'left',
    label: 'Left lane',
    variant: 'Ultrafast',
    model: 'deepseek-v4p1-flash-1214-ultrafast',
  }),
  Object.freeze({
    id: 'right',
    side: 'right',
    label: 'Right lane',
    variant: 'Standard',
    model: 'deepseek-v4p1-flash-1214',
  }),
]);

export const FIRST_PROMPT = 'A metronome that locks to my taps.';
