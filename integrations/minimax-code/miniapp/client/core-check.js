// Asked once as the page starts, so a page and a sound core from different versions say
// so before anything is played or measured.
import { Core, MISMATCH } from './core-host.js';

export async function coreProblem() {
  try {
    const response = await fetch('/engine/paw-core.wasm');
    // A missing core is reported where the sound needs it.
    if (!response.ok) return '';
    new Core(await response.arrayBuffer());
  } catch (error) {
    if (error && error.message === MISMATCH) return MISMATCH;
  }
  return '';
}
