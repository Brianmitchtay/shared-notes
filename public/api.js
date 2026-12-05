// Thin client for the server's JSON API. The preview build swaps this file for
// mock-api.js, which implements the same functions in the browser.
window.API = (() => {
  async function req(method, url, body) {
    const res = await fetch('/api' + url, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'shared-notes' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
    return data;
  }

  return {
    me: () => req('GET', '/me'),
    login: (username, password) => req('POST', '/login', { username, password }),
    logout: () => req('POST', '/logout', {}),
    listNotes: () => req('GET', '/notes'),
    createNote: (note) => req('POST', '/notes', note),
    getNote: (id) => req('GET', `/notes/${id}`),
    updateNote: (id, patch) => req('PATCH', `/notes/${id}`, patch),
    deleteNote: (id) => req('DELETE', `/notes/${id}`),
    addItems: (noteId, items, afterId) => req('POST', `/notes/${noteId}/items`, { items, afterId }),
    updateItem: (id, patch) => req('PATCH', `/items/${id}`, patch),
    deleteItem: (id) => req('DELETE', `/items/${id}`),
    reorderItems: (noteId, ids) => req('PUT', `/notes/${noteId}/order`, { ids }),
    setAllChecked: (noteId, checked) => req('POST', `/notes/${noteId}/check-all`, { checked }),
  };
})();
