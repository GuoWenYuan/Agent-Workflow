// Preserve the user's reading and editing position during background updates.
export function captureLiveView(root) {
  const selectors = ['.main', '.timeline', '.panel-content', '.conversation-items', '.group-announcement', '.group-members', '.tabs'];
  const scroll = selectors.flatMap(selector => [...root.querySelectorAll(selector)].map((element, index) => ({
    selector, index, top: element.scrollTop, left: element.scrollLeft,
    bottom: selector === '.timeline' && element.scrollHeight - element.clientHeight - element.scrollTop < 80
  })));
  const details = [...root.querySelectorAll('details')].map(element => ({ open: element.open, label: element.querySelector('summary')?.textContent }));
  const active = document.activeElement;
  const selector = active?.matches('.composer textarea') ? '.composer textarea' :
    ['connectionSearch', 'conversationSearch'].includes(active?.id) ? '#' + active.id : null;
  const editing = selector ? { selector, value: active.value, start: active.selectionStart, end: active.selectionEnd,
    direction: active.selectionDirection, top: active.scrollTop, left: active.scrollLeft, focused: document.hasFocus() } : null;
  return () => {
    [...root.querySelectorAll('details')].forEach((element, index) => {
      if (details[index]?.label === element.querySelector('summary')?.textContent) element.open = details[index].open;
    });
    if (editing) {
      const input = root.querySelector(editing.selector);
      if (input) {
        input.value = editing.value;
        // Background windows must never be activated by an incoming event.
        if (editing.focused && document.hasFocus()) input.focus({ preventScroll: true });
        input.setSelectionRange(editing.start, editing.end, editing.direction);
        input.scrollTop = editing.top; input.scrollLeft = editing.left;
      }
    }
    for (const saved of scroll) {
      const element = root.querySelectorAll(saved.selector)[saved.index];
      if (element) { element.scrollTop = saved.bottom ? element.scrollHeight : saved.top; element.scrollLeft = saved.left; }
    }
  };
}
