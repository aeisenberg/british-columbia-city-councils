function safeUrl(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

function requestChain(request) {
  const chain = [];
  for (let current = request; current; current = current.redirectedFrom()) {
    chain.unshift(safeUrl(current.url()));
  }
  return chain;
}

export function traceResource(context, targetUrl, log = record => console.log(JSON.stringify(record))) {
  const target = safeUrl(targetUrl);
  const requests = new Map();

  function matches(request) {
    return requestChain(request).includes(target);
  }

  function onRequest(request) {
    const navigation = request.isNavigationRequest();
    const type = navigation ? 'navigation' : request.resourceType();
    if (!navigation && type !== 'fetch') return;
    if (!matches(request)) return;
    requests.set(request, { request, type });
  }

  function onResponse(response) {
    const entry = requests.get(response.request());
    if (!entry) return;
    log({
      type: entry.type,
      method: entry.request.method(),
      url: safeUrl(entry.request.url()),
      redirectChain: requestChain(entry.request),
      status: response.status(),
      cfRay: response.headers()['cf-ray'] ?? null,
    });
  }

  context.on('request', onRequest);
  context.on('response', onResponse);
  return () => {
    context.off('request', onRequest);
    context.off('response', onResponse);
  };
}
