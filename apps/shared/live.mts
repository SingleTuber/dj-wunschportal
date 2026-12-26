// Both streams send the current state (or a refresh signal) immediately on connect.
export const connectionScript = `
function follow(url, receive, disconnected) {
  const warning = document.querySelector("#connection");
  const button = document.querySelector("#reconnect");
  let source;
  let retry;
  let delay = 1000;
  let stopped = false;

  function connect() {
    if (stopped) return;
    clearTimeout(retry);
    warning.hidden = false;
    disconnected?.();
    source?.close();
    const current = new EventSource(url);
    source = current;
    current.onerror = () => {
      if (current !== source) return;
      warning.hidden = false;
      disconnected?.();
      // CONNECTING is handled by EventSource itself. Never open a parallel stream.
      if (current.readyState !== EventSource.CLOSED) return;
      clearTimeout(retry);
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15000);
    };
    current.onmessage = event => {
      if (current !== source) return;
      const finish = result => { if (source===current && current.readyState===EventSource.OPEN && result===true) { warning.hidden=true; delay=1000; } };
      try {
        const result=receive(event,current);
        if(result && typeof result.then==="function")return result.then(finish,()=>{warning.hidden=false;current.close();current.onerror();});
        finish(result);
      } catch {
        warning.hidden=false;current.close();current.onerror();
      }
    };
  }
  button.onclick = connect;
  connect();
  connect.stop = () => {
    stopped = true;
    clearTimeout(retry);
    const old = source;
    source = undefined;
    old?.close();
  };
  return connect;
}`;
