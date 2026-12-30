const features = [
  ['Mixer', '/mixer.js'],
  ['Automation', '/automation.js'],
  ['Master', '/master.js'],
  ['Effects', '/fx.js'],
  ['Clip view', '/clip/view.js'],
  ['Many files', '/batch.js'],
  ['Shelf', '/shelf.js'],
  ['Search', '/find.js'],
  ['Note check', '/note-check.js'],
  ['Song folder', '/storage.js'],
];

export async function mountFeatures(alert, load = (path) => import(path)) {
  const failed = [];
  await Promise.all(features.map(async ([name, path]) => {
    try {
      const feature = await load(path);
      await feature.mount();
    } catch (error) {
      console.warn('Studio feature unavailable', path, error);
      failed.push(name);
      alert.textContent = failed.join(', ') + ' unavailable. Reload Studio. If this continues, check the installed Studio files.';
      alert.hidden = false;
    }
  }));
}
