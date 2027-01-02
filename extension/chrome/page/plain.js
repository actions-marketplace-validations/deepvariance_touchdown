// Runs in the page itself for one click. The agent clicks with the key for "in a new tab" held down, so that a
// window which the page opens stays in the background. The page's own code gets a plain click, as if by hand.
{
  const types = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"];
  const plain = (e) => {
    if (!e.isTrusted) return;
    const held = e.getModifierState;
    Object.defineProperties(e, {
      metaKey: { value: false }, ctrlKey: { value: false },
      getModifierState: { value: (key) => (key === "Meta" || key === "Control" ? false : held.call(e, key)) },
    });
  };
  for (const type of types) window.addEventListener(type, plain, true);
  setTimeout(() => types.forEach((type) => window.removeEventListener(type, plain, true)), 1500);
}
