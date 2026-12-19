/* Hold one request open and draw only what is new. The server answers the moment
   something exists, so this is a push channel without a push service. */

var API = '',
  pending = {},
  serial = Math.floor(Math.random() * 1000000);
function Request() {
  var id = ++serial;
  this.open = function (method, path) {
    this.path = path;
  };
  this.send = function () {
    pending[id] = this;
    window.vipa.request(id, this.path);
  };
  this.abort = function () {
    delete pending[id];
  };
}
function receive(id, body) {
  var x = pending[id];
  delete pending[id];
  if (!x) return;
  if (body === null) {
    x.onerror();
    return;
  }
  x.status = 200;
  x.responseText = body;
  x.onload();
}
