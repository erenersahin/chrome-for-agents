const $ = (id) => document.getElementById(id);

function render(s) {
  $('enabled').checked = s.enabled;
  if (document.activeElement !== $('port')) $('port').value = s.port;
  $('dot').className = `dot ${!s.enabled ? 'off' : s.connected ? 'on' : 'wait'}`;
  $('status').textContent = !s.enabled
    ? 'Off: agents cannot use this profile'
    : s.connected
      ? `Connected to the bridge on port ${s.port}`
      : `Waiting for an agent on port ${s.port}…`;
}

const send = (msg) => chrome.runtime.sendMessage(msg).then(render, () => {});

$('enabled').addEventListener('change', (e) => send({ type: 'setEnabled', enabled: e.target.checked }));
$('port').addEventListener('change', (e) => send({ type: 'setPort', port: Number(e.target.value) }));

send({ type: 'status' });
setInterval(() => send({ type: 'status' }), 1000);
