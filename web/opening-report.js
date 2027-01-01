// @ts-check
// No opener, UI modules or session credential. Accept only an exact, single-use report URL.
(() => {
  const id = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const failed = () => { document.body.textContent = 'The report could not be opened. Reopen it from Results.'; };
  if (!/^[a-f0-9-]{36}$/.test(id)) return failed();
  const channel = new BroadcastChannel('report-' + id);
  const timer = setTimeout(() => { channel.close(); failed(); }, 30000);
  channel.onmessage = ({ data }) => {
    clearTimeout(timer);
    channel.close();
    if (typeof data === 'string' && /^\/report\?(?:run=[\w-]+&)?ticket=[a-f0-9]{48}$/.test(data)) {
      location.replace(data);
    } else failed();
  };
  channel.postMessage('ready');
})();
