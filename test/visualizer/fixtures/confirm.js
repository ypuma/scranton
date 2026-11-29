// The shared confirm dialog as the control panel's tests read it: the question of confirm-store.js, and OK or
// Cancel pressed. The island that draws it has its own tests (confirm-dialog.test.js).
export function confirmProbe(store) {
  const s = () => store.snapshot();
  return {
    get open() { return s().open; },
    get title() { return s().title; },
    get detail() { return s().detail; },
    get ok() { return s().ok; },
    get error() { return s().error; },
    get busy() { return s().busy; },
    accept: () => store.accept(),
    cancel: () => store.cancel(),
  };
}
