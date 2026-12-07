/**
 * fp-script.js — 由指纹配置生成"页面主世界注入脚本"源码。
 * 该脚本通过 CDP Page.addScriptToEvaluateOnNewDocument 注入，
 * 在每个 document（含 iframe）的任何页面脚本之前执行。
 *
 * 关键要求：
 * - 完全自包含（无 require、无外部依赖）
 * - 所有被改写的函数做 toString 伪装（返回 [native code]）
 * - 噪声确定性：同 seed 每次读取结果一致
 */
'use strict';

function buildInjectionScript(config) {
  const cfgJson = JSON.stringify(config);
  return `(function () {
'use strict';
if (window.__mirageFpApplied) return;
try { Object.defineProperty(window, '__mirageFpApplied', { value: true, configurable: false, writable: false }); } catch (e) { return; }

var CFG = ${cfgJson};

/* ================= 基础工具 ================= */
function hashStr(s) {
  var h = 2166136261 >>> 0;
  for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function mulberry32(seed) {
  var a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* toString 伪装：让改写后的函数看起来是原生函数 */
var origFnToString = Function.prototype.toString;
var nativeNames = new WeakMap();
function markNative(fn, name) { nativeNames.set(fn, 'function ' + name + '() { [native code] }'); return fn; }
var newToString = function toString() {
  if (nativeNames.has(this)) return nativeNames.get(this);
  return origFnToString.call(this);
};
markNative(newToString, 'toString');
Function.prototype.toString = newToString;

function defProp(obj, name, getter, name4native) {
  try {
    Object.defineProperty(obj, name, {
      get: markNative(getter, name4native || ('get ' + name)),
      configurable: true,
      enumerable: true
    });
  } catch (e) {}
}
function defValue(obj, name, value) {
  try { Object.defineProperty(obj, name, { value: value, configurable: true, writable: true, enumerable: true }); } catch (e) {}
}

/* ================= navigator 基础属性 ================= */
var NavProto = Navigator.prototype;
defProp(NavProto, 'userAgent', function () { return CFG.userAgent; });
defProp(NavProto, 'appVersion', function () { return CFG.userAgent.replace('Mozilla/', ''); });
defProp(NavProto, 'appName', function () { return 'Netscape'; });
defProp(NavProto, 'platform', function () { return CFG.platform; });
defProp(NavProto, 'vendor', function () { return CFG.vendor; });
defProp(NavProto, 'vendorSub', function () { return ''; });
defProp(NavProto, 'productSub', function () { return '20030107'; });
defProp(NavProto, 'product', function () { return 'Gecko'; });
defProp(NavProto, 'language', function () { return CFG.languages[0]; });
defProp(NavProto, 'languages', function () { return Object.freeze(CFG.languages.slice()); });
defProp(NavProto, 'hardwareConcurrency', function () { return CFG.hardwareConcurrency; });
defProp(NavProto, 'deviceMemory', function () { return CFG.deviceMemory; });
defProp(NavProto, 'maxTouchPoints', function () { return CFG.maxTouchPoints; });
defProp(NavProto, 'webdriver', function () { return false; });
defProp(NavProto, 'pdfViewerEnabled', function () { return true; });
defProp(NavProto, 'cookieEnabled', function () { return true; });
defProp(NavProto, 'onLine', function () { return true; });
defProp(NavProto, 'doNotTrack', function () { return null; });

/* ================= UA Client Hints（navigator.userAgentData） ================= */
function makeUAData() {
  var brands = CFG.uaBrands.map(function (b) { return Object.freeze({ brand: b.brand, version: b.version }); });
  var fullList = CFG.uaFullVersionList.map(function (b) { return Object.freeze({ brand: b.brand, version: b.version }); });
  var uaData = {
    brands: Object.freeze(brands),
    mobile: CFG.uaMobile,
    platform: CFG.uaPlatform
  };
  defProp(uaData, 'brands', function () { return Object.freeze(CFG.uaBrands.map(function (b) { return Object.freeze({ brand: b.brand, version: b.version }); })); });
  defProp(uaData, 'mobile', function () { return CFG.uaMobile; });
  defProp(uaData, 'platform', function () { return CFG.uaPlatform; });
  uaData.getHighEntropyValues = markNative(function getHighEntropyValues(hints) {
    var out = {
      brands: CFG.uaBrands.map(function (b) { return { brand: b.brand, version: b.version }; }),
      mobile: CFG.uaMobile,
      platform: CFG.uaPlatform
    };
    (hints || []).forEach(function (h) {
      if (h === 'architecture') out.architecture = CFG.uaArchitecture;
      else if (h === 'bitness') out.bitness = CFG.uaBitness;
      else if (h === 'model') out.model = CFG.uaModel;
      else if (h === 'platformVersion') out.platformVersion = CFG.uaPlatformVersion;
      else if (h === 'uaFullVersion') out.uaFullVersion = CFG.uaFullVersion;
      else if (h === 'fullVersionList') out.fullVersionList = CFG.uaFullVersionList.map(function (b) { return { brand: b.brand, version: b.version }; });
      else if (h === 'wow64') out.wow64 = CFG.uaWow64;
    });
    return Promise.resolve(out);
  }, 'getHighEntropyValues');
  uaData.toJSON = markNative(function toJSON() {
    return { brands: CFG.uaBrands.map(function (b) { return { brand: b.brand, version: b.version }; }), mobile: CFG.uaMobile, platform: CFG.uaPlatform };
  }, 'toJSON');
  return uaData;
}
try {
  // 无论 window.NavigatorUAData 是否存在都覆盖 userAgentData。
  // Electron 中原生 getHighEntropyValues 依赖浏览器进程 UA-CH IPC，可能永久挂起，
  // 因此必须用注入实现替换（Electron 43 不暴露 NavigatorUAData 构造函数）。
  var uaObj = makeUAData();
  if (window.NavigatorUAData && window.NavigatorUAData.prototype) {
    try { Object.setPrototypeOf(uaObj, window.NavigatorUAData.prototype); } catch (e) {}
  }
  defProp(NavProto, 'userAgentData', function () { return uaObj; });
} catch (e) {}

/* ================= 插件与 MIME 类型（模拟真实 Chrome 的 5 个 PDF 插件） ================= */
try {
  function makeMimeType(mt) {
    var o = { type: mt.type, suffixes: mt.suffixes, description: mt.description };
    Object.setPrototypeOf(o, MimeType.prototype);
    return o;
  }
  var mimeObjs = ${JSON.stringify([])}; // 占位避免模板内嵌混乱
  var CHROME_MIMES = [
    { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
    { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' }
  ];
  var mimeArr = CHROME_MIMES.map(makeMimeType);
  var mimeTypeArray = [];
  mimeArr.forEach(function (m, i) { mimeTypeArray.push(m); });
  Object.setPrototypeOf(mimeTypeArray, MimeTypeArray.prototype);
  mimeArr.forEach(function (m) { try { Object.defineProperty(mimeTypeArray, m.type, { value: m, configurable: true }); } catch (e) {} });
  mimeTypeArray.item = markNative(function item(i) { return this[i] || null; }, 'item');
  mimeTypeArray.namedItem = markNative(function namedItem(n) { return this[n] || null; }, 'namedItem');

  var CHROME_PLUGINS = [
    { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format' }
  ];
  var pluginArr = [];
  CHROME_PLUGINS.forEach(function (p) {
    var po = { name: p.name, filename: p.filename, description: p.description, length: mimeArr.length };
    mimeArr.forEach(function (m, i) { po[i] = m; try { Object.defineProperty(po, m.type, { value: m, configurable: true }); } catch (e) {} });
    po.item = markNative(function item(i) { return this[i] || null; }, 'item');
    po.namedItem = markNative(function namedItem(n) { return this[n] || null; }, 'namedItem');
    Object.setPrototypeOf(po, Plugin.prototype);
    pluginArr.push(po);
  });
  Object.setPrototypeOf(pluginArr, PluginArray.prototype);
  pluginArr.forEach(function (p) { try { Object.defineProperty(pluginArr, p.name, { value: p, configurable: true }); } catch (e) {} });
  pluginArr.item = markNative(function item(i) { return this[i] || null; }, 'item');
  pluginArr.namedItem = markNative(function namedItem(n) { return this[n] || null; }, 'namedItem');
  pluginArr.refresh = markNative(function refresh() {}, 'refresh');
  defProp(NavProto, 'plugins', function () { return pluginArr; });
  defProp(NavProto, 'mimeTypes', function () { return mimeTypeArray; });
} catch (e) {}

/* ================= 屏幕与窗口 ================= */
defProp(Screen.prototype, 'width', function () { return CFG.screen.width; });
defProp(Screen.prototype, 'height', function () { return CFG.screen.height; });
defProp(Screen.prototype, 'availWidth', function () { return CFG.screen.availWidth; });
defProp(Screen.prototype, 'availHeight', function () { return CFG.screen.availHeight; });
defProp(Screen.prototype, 'colorDepth', function () { return CFG.screen.colorDepth; });
defProp(Screen.prototype, 'pixelDepth', function () { return CFG.screen.pixelDepth; });
defProp(window, 'devicePixelRatio', function () { return CFG.screen.dpr; });
defProp(window, 'outerWidth', function () { return window.innerWidth + CFG.windowChrome.dx; });
defProp(window, 'outerHeight', function () { return window.innerHeight + CFG.windowChrome.dy; });
try {
  defProp(ScreenOrientation.prototype, 'type', function () {
    return CFG.screen.width >= CFG.screen.height ? 'landscape-primary' : 'portrait-primary';
  });
  defProp(ScreenOrientation.prototype, 'angle', function () { return 0; });
} catch (e) {}

/* matchMedia 与分辨率相关媒体查询自洽 */
try {
  var origMatchMedia = window.matchMedia.bind(window);
  var newMatchMedia = function matchMedia(query) {
    var q = String(query);
    var m = origMatchMedia(q);
    var dm = q.match(/device-width\\s*:\\s*(\\d+)px/);
    var dh = q.match(/device-height\\s*:\\s*(\\d+)px/);
    if (!dm && !dh) return m;
    var val = dm ? CFG.screen.width : CFG.screen.height;
    var num = dm ? parseInt(dm[1], 10) : parseInt(dh[1], 10);
    var matches = m.matches;
    if (/min-/.test(q)) matches = val >= num;
    else if (/max-/.test(q)) matches = val <= num;
    else matches = val === num;
    var fake = {
      matches: matches, media: m.media,
      onchange: null,
      addListener: markNative(function addListener(cb) { m.addListener(cb); }, 'addListener'),
      removeListener: markNative(function removeListener(cb) { m.removeListener(cb); }, 'removeListener'),
      addEventListener: markNative(function addEventListener(t, cb) { m.addEventListener(t, cb); }, 'addEventListener'),
      removeEventListener: markNative(function removeEventListener(t, cb) { m.removeEventListener(t, cb); }, 'removeEventListener'),
      dispatchEvent: markNative(function dispatchEvent(ev) { return m.dispatchEvent(ev); }, 'dispatchEvent')
    };
    Object.setPrototypeOf(fake, MediaQueryList.prototype);
    return fake;
  };
  markNative(newMatchMedia, 'matchMedia');
  window.matchMedia = newMatchMedia;
} catch (e) {}

/* ================= 时区（Intl + Date，自动处理夏令时） ================= */
var OrigDTF = Intl.DateTimeFormat;
var tzOffsetCache = {};
function tzOffsetMinutes(date) {
  try {
    var key = Math.floor(date.getTime() / 86400000);
    if (tzOffsetCache[key] !== undefined) return tzOffsetCache[key];
    var dtf = new OrigDTF('en-US', {
      timeZone: CFG.timezone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric'
    });
    var parts = dtf.formatToParts(date);
    var map = {};
    for (var i = 0; i < parts.length; i++) map[parts[i].type] = parts[i].value;
    var asUTC = Date.UTC(+map.year, +map.month - 1, +map.day, +map.hour, +map.minute, +map.second);
    var off = Math.round((asUTC - date.getTime()) / 60000);
    tzOffsetCache[key] = off;
    return off;
  } catch (e) {
    // 兜底：返回配置的目标时区偏移。
    // 严禁再调用 new Date().getTimezoneOffset()——它已被覆盖为 tzOffsetMinutes，会无限递归卡死主线程。
    return typeof CFG.tzOffset === 'number' ? CFG.tzOffset : 0;
  }
}
var NewDTF = function DateTimeFormat(locales, options) {
  var opts = options || {};
  if (!opts.timeZone) {
    opts = Object.assign({}, opts, { timeZone: CFG.timezone });
  }
  return new OrigDTF(locales, opts);
};
NewDTF.prototype = OrigDTF.prototype;
NewDTF.supportedLocalesOf = OrigDTF.supportedLocalesOf;
markNative(NewDTF, 'DateTimeFormat');
Intl.DateTimeFormat = NewDTF;

var origGetTzOffset = Date.prototype.getTimezoneOffset;
var newGetTzOffset = function getTimezoneOffset() {
  return -tzOffsetMinutes(this);
};
markNative(newGetTzOffset, 'getTimezoneOffset');
Date.prototype.getTimezoneOffset = newGetTzOffset;

/* ================= Canvas 指纹噪声 ================= */
function pixelNoise(i, channel, value) {
  var rng = mulberry32((CFG.noise.canvas ^ hashStr(i + ':' + channel)) >>> 0);
  if (rng() < 0.03) {
    var delta = Math.floor(rng() * 3) - 1; // -1, 0, 1
    var nv = value + delta;
    return nv < 0 ? 0 : (nv > 255 ? 255 : nv);
  }
  return value;
}
function noiseImageData(imageData) {
  var d = imageData.data;
  for (var i = 0; i < d.length; i += 4) {
    var p = i / 4;
    d[i] = pixelNoise(p, 0, d[i]);
    d[i + 1] = pixelNoise(p, 1, d[i + 1]);
    d[i + 2] = pixelNoise(p, 2, d[i + 2]);
  }
  return imageData;
}
try {
  var origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
  var newGetImageData = function getImageData(sx, sy, sw, sh, settings) {
    var img = origGetImageData.apply(this, arguments);
    return noiseImageData(img);
  };
  markNative(newGetImageData, 'getImageData');
  CanvasRenderingContext2D.prototype.getImageData = newGetImageData;

  function noisySnapshot(canvas, cb) {
    var tmp = document.createElement('canvas');
    tmp.width = canvas.width; tmp.height = canvas.height;
    var ctx = tmp.getContext('2d');
    ctx.drawImage(canvas, 0, 0);
    var img = ctx.getImageData(0, 0, tmp.width, tmp.height);
    ctx.putImageData(noiseImageData(img), 0, 0);
    return cb(tmp);
  }
  var origToDataURL = HTMLCanvasElement.prototype.toDataURL;
  var newToDataURL = function toDataURL(type, quality) {
    var self = this;
    try {
      return noisySnapshot(self, function (t) { return origToDataURL.apply(t, [type, quality]); });
    } catch (e) { return origToDataURL.apply(self, arguments); }
  };
  markNative(newToDataURL, 'toDataURL');
  HTMLCanvasElement.prototype.toDataURL = newToDataURL;

  var origToBlob = HTMLCanvasElement.prototype.toBlob;
  var newToBlob = function toBlob(callback, type, quality) {
    var self = this;
    try {
      return noisySnapshot(self, function (t) { return origToBlob.call(t, callback, type, quality); });
    } catch (e) { return origToBlob.apply(self, arguments); }
  };
  markNative(newToBlob, 'toBlob');
  HTMLCanvasElement.prototype.toBlob = newToBlob;

  /* measureText 微小噪声 */
  var origMeasureText = CanvasRenderingContext2D.prototype.measureText;
  var newMeasureText = function measureText(text) {
    var tm = origMeasureText.apply(this, arguments);
    var rng = mulberry32((CFG.noise.text ^ hashStr(String(text))) >>> 0);
    var eps = (rng() - 0.5) * 0.02;
    var fake = {
      width: tm.width + eps,
      actualBoundingBoxLeft: tm.actualBoundingBoxLeft,
      actualBoundingBoxRight: tm.actualBoundingBoxRight + eps,
      actualBoundingBoxAscent: tm.actualBoundingBoxAscent,
      actualBoundingBoxDescent: tm.actualBoundingBoxDescent,
      fontBoundingBoxAscent: tm.fontBoundingBoxAscent,
      fontBoundingBoxDescent: tm.fontBoundingBoxDescent,
      emHeightAscent: tm.emHeightAscent,
      emHeightDescent: tm.emHeightDescent,
      hangingBaseline: tm.hangingBaseline,
      alphabeticBaseline: tm.alphabeticBaseline,
      ideographicBaseline: tm.ideographicBaseline
    };
    Object.setPrototypeOf(fake, TextMetrics.prototype);
    return fake;
  };
  markNative(newMeasureText, 'measureText');
  CanvasRenderingContext2D.prototype.measureText = newMeasureText;
} catch (e) {}

/* ================= WebGL 伪装 ================= */
try {
  function patchGL(proto) {
    if (!proto) return;
    var origGetParameter = proto.getParameter;
    var newGetParameter = function getParameter(pname) {
      if (pname === 37445) return CFG.webgl.unmaskedVendor;   // UNMASKED_VENDOR_WEBGL
      if (pname === 37446) return CFG.webgl.unmaskedRenderer; // UNMASKED_RENDERER_WEBGL
      return origGetParameter.apply(this, arguments);
    };
    markNative(newGetParameter, 'getParameter');
    proto.getParameter = newGetParameter;

    var origGetSPF = proto.getShaderPrecisionFormat;
    if (origGetSPF) {
      var newGetSPF = function getShaderPrecisionFormat(shaderType, precisionType) {
        var r = origGetSPF.apply(this, arguments);
        return { rangeMin: r.rangeMin, rangeMax: r.rangeMax, precision: r.precision };
      };
      markNative(newGetSPF, 'getShaderPrecisionFormat');
      proto.getShaderPrecisionFormat = newGetSPF;
    }
  }
  patchGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
  patchGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
} catch (e) {}

/* ================= Audio 指纹噪声 ================= */
try {
  function audioNoise(idx, value) {
    var rng = mulberry32((CFG.noise.audio ^ hashStr('a' + idx)) >>> 0);
    return value + (rng() - 0.5) * 2e-7;
  }
  var origGetChannelData = AudioBuffer.prototype.getChannelData;
  var newGetChannelData = function getChannelData(channel) {
    var arr = origGetChannelData.apply(this, arguments);
    var step = 97; // 抽样加噪，控制性能开销
    for (var i = 0; i < arr.length; i += step) arr[i] = audioNoise(i, arr[i]);
    return arr;
  };
  markNative(newGetChannelData, 'getChannelData');
  AudioBuffer.prototype.getChannelData = newGetChannelData;

  var origGFFD = AnalyserNode.prototype.getFloatFrequencyData;
  var newGFFD = function getFloatFrequencyData(array) {
    origGFFD.apply(this, arguments);
    for (var i = 0; i < array.length; i++) array[i] = audioNoise(i, array[i]);
  };
  markNative(newGFFD, 'getFloatFrequencyData');
  AnalyserNode.prototype.getFloatFrequencyData = newGFFD;

  var origGBFD = AnalyserNode.prototype.getByteFrequencyData;
  var newGBFD = function getByteFrequencyData(array) {
    origGBFD.apply(this, arguments);
    var rng = mulberry32(CFG.noise.audio >>> 0);
    for (var i = 0; i < array.length; i += 13) {
      var d = Math.floor(rng() * 3) - 1;
      var nv = array[i] + d;
      array[i] = nv < 0 ? 0 : (nv > 255 ? 255 : nv);
    }
  };
  markNative(newGBFD, 'getByteFrequencyData');
  AnalyserNode.prototype.getByteFrequencyData = newGBFD;
} catch (e) {}

/* ================= 电池 / 网络信息 / 存储配额 ================= */
try {
  var fakeBattery = {
    charging: CFG.battery.charging,
    chargingTime: CFG.battery.chargingTime,
    dischargingTime: CFG.battery.dischargingTime,
    level: CFG.battery.level,
    addEventListener: markNative(function addEventListener() {}, 'addEventListener'),
    removeEventListener: markNative(function removeEventListener() {}, 'removeEventListener'),
    onchargingchange: null, onchargingtimechange: null,
    ondischargingtimechange: null, onlevelchange: null
  };
  NavProto.getBattery = markNative(function getBattery() { return Promise.resolve(fakeBattery); }, 'getBattery');
} catch (e) {}

try {
  var fakeConn = {};
  defProp(fakeConn, 'effectiveType', function () { return CFG.connection.effectiveType; });
  defProp(fakeConn, 'downlink', function () { return CFG.connection.downlink; });
  defProp(fakeConn, 'rtt', function () { return CFG.connection.rtt; });
  defProp(fakeConn, 'saveData', function () { return CFG.connection.saveData; });
  fakeConn.addEventListener = markNative(function addEventListener() {}, 'addEventListener');
  fakeConn.removeEventListener = markNative(function removeEventListener() {}, 'removeEventListener');
  if (window.NetworkInformation) Object.setPrototypeOf(fakeConn, NetworkInformation.prototype);
  defProp(NavProto, 'connection', function () { return fakeConn; });
} catch (e) {}

try {
  if (navigator.storage && navigator.storage.estimate) {
    var origEstimate = navigator.storage.estimate.bind(navigator.storage);
    navigator.storage.estimate = markNative(function estimate() {
      return origEstimate().then(function (r) {
        return { quota: CFG.storageQuota, usage: Math.min(r.usage || 0, CFG.storageQuota), usageDetails: r.usageDetails };
      });
    }, 'estimate');
  }
} catch (e) {}

/* ================= 媒体设备 ================= */
try {
  var fakeDevices = [];
  var kindSeq = [];
  var i;
  for (i = 0; i < CFG.mediaDevices.audioinput; i++) kindSeq.push('audioinput');
  for (i = 0; i < CFG.mediaDevices.videoinput; i++) kindSeq.push('videoinput');
  for (i = 0; i < CFG.mediaDevices.audiooutput; i++) kindSeq.push('audiooutput');
  kindSeq.forEach(function (kind, idx) {
    var dev = {
      deviceId: CFG.mediaDevices.deviceIds[idx % CFG.mediaDevices.deviceIds.length],
      groupId: CFG.mediaDevices.groupIds[idx % CFG.mediaDevices.groupIds.length],
      kind: kind,
      label: ''
    };
    defProp(dev, 'deviceId', function () { return dev.deviceId; });
    Object.setPrototypeOf(dev, MediaDeviceInfo.prototype);
    fakeDevices.push(dev);
  });
  if (navigator.mediaDevices) {
    navigator.mediaDevices.enumerateDevices = markNative(function enumerateDevices() {
      return Promise.resolve(fakeDevices.slice());
    }, 'enumerateDevices');
  }
} catch (e) {}

/* ================= 语音合成 ================= */
try {
  if (window.speechSynthesis) {
    var fakeVoices = CFG.voices.map(function (v, idx) {
      var vo = {
        name: v.name, lang: v.lang,
        default: idx === 0,
        localService: true,
        voiceURI: v.name
      };
      Object.setPrototypeOf(vo, SpeechSynthesisVoice.prototype);
      return vo;
    });
    speechSynthesis.getVoices = markNative(function getVoices() { return fakeVoices.slice(); }, 'getVoices');
  }
} catch (e) {}

/* ================= 权限一致性 ================= */
try {
  var origQuery = Permissions.prototype.query;
  var newQuery = function query(desc) {
    if (desc && desc.name === 'notifications' && window.Notification && Notification.permission === 'denied') {
      return Promise.resolve({ state: 'denied', onchange: null });
    }
    return origQuery.apply(this, arguments);
  };
  markNative(newQuery, 'query');
  Permissions.prototype.query = newQuery;
} catch (e) {}

/* ================= window.chrome 补全 ================= */
try {
  if (!window.chrome) defValue(window, 'chrome', {});
  if (!window.chrome.runtime) defValue(window.chrome, 'runtime', {
    connect: markNative(function connect() { return { onMessage: { addListener: function () {} }, postMessage: function () {}, disconnect: function () {} }; }, 'connect'),
    sendMessage: markNative(function sendMessage() {}, 'sendMessage'),
    id: undefined
  });
  if (!window.chrome.app) defValue(window.chrome, 'app', {
    isInstalled: false,
    InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
    RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
    getDetails: markNative(function getDetails() { return null; }, 'getDetails'),
    getIsInstalled: markNative(function getIsInstalled() { return false; }, 'getIsInstalled'),
    installState: markNative(function installState(cb) { if (cb) cb('not_installed'); }, 'installState'),
    runningState: markNative(function runningState() { return 'cannot_run'; }, 'runningState')
  });
  if (!window.chrome.csi) defValue(window.chrome, 'csi', markNative(function csi() { return { startE: Date.now(), onloadT: Date.now(), pageT: 0, tran: 15 }; }, 'csi'));
  if (!window.chrome.loadTimes) defValue(window.chrome, 'loadTimes', markNative(function loadTimes() {
    var n = performance.timing ? performance.timing.navigationStart / 1000 : Date.now() / 1000;
    return {
      commitLoadTime: n, connectionInfo: 'h2', finishDocumentLoadTime: n,
      finishLoadTime: n, firstPaintAfterLoadTime: 0, firstPaintTime: n,
      navigationType: 'Other', npnNegotiatedProtocol: 'h2', requestTime: n,
      startLoadTime: n, wasAlternateProtocolAvailable: false,
      wasFetchedViaSpdy: true, wasNpnNegotiated: true
    };
  }, 'loadTimes'));
} catch (e) {}

/* ================= WebRTC 防护 ================= */
if (CFG.webrtc === 'disabled') {
  defValue(window, 'RTCPeerConnection', undefined);
  defValue(window, 'webkitRTCPeerConnection', undefined);
  defValue(window, 'RTCSessionDescription', undefined);
  defValue(window, 'RTCIceCandidate', undefined);
} else {
  /* protected：过滤 ICE candidate 中任何 IP 字面量（与 Chromium disable_non_proxied_udp 策略叠加） */
  try {
    var OrigRTC = window.RTCPeerConnection;
    if (OrigRTC) {
      function sanitizeSdp(sdp) {
        if (!sdp) return sdp;
        // ICE candidate 行格式：candidate:FOUNDATION COMPONENT PROTOCOL(udp/tcp) PRIORITY IP PORT TYPE ...
        // 协议在 IP 之前。匹配并替换 IP 字面量（mDNS 保留）。
        return String(sdp).replace(/(candidate:[^\\s]+ \\d+ (?:udp|tcp) \\d+ )([0-9a-fA-F:.]+)( \\d+ )/gi, function (m, pre, ip, post) {
          if (/^[0-9a-fA-F]{4,}\\.local$/.test(ip)) return m; // mDNS 保留
          return pre + '00000000-0000-0000-0000-000000000000.local' + post;
        });
      }
      var NewRTC = function RTCPeerConnection(configuration, constraints) {
        var pc = new OrigRTC(configuration, constraints);
        // 拦截 onicecandidate 属性赋值（页面常用 pc.onicecandidate = fn，addEventListener 包装覆盖不到）
        var onIce = null;
        try {
          Object.defineProperty(pc, 'onicecandidate', {
            configurable: true,
            enumerable: true,
            get: function () { return onIce; },
            set: function (fn) {
              onIce = fn;
              if (fn) {
                pc.addEventListener('icecandidate', function (ev) {
                  try {
                    if (ev && ev.candidate && ev.candidate.candidate) {
                      var c = ev.candidate;
                      var fake = { candidate: sanitizeSdp(c.candidate), sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment };
                      Object.setPrototypeOf(fake, RTCIceCandidate.prototype);
                      var fakeEv = { type: 'icecandidate', candidate: fake, target: pc };
                      return fn.call(pc, fakeEv);
                    }
                  } catch (e) {}
                  return fn.call(pc, ev);
                });
              }
            }
          });
        } catch (e) {}
        var origAddIce = pc.addEventListener.bind(pc);
        pc.addEventListener = markNative(function addEventListener(type, listener, options) {
          if (type === 'icecandidate' && listener) {
            var wrapped = function (ev) {
              if (ev && ev.candidate && ev.candidate.candidate) {
                try {
                  var c = ev.candidate;
                  var fake = { candidate: sanitizeSdp(c.candidate), sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment };
                  Object.setPrototypeOf(fake, RTCIceCandidate.prototype);
                  var fakeEv = { type: 'icecandidate', candidate: fake, target: pc };
                  return listener.call(pc, fakeEv);
                } catch (e) { return listener.call(pc, ev); }
              }
              return listener.call(pc, ev);
            };
            return origAddIce(type, wrapped, options);
          }
          return origAddIce(type, listener, options);
        }, 'addEventListener');
        return pc;
      };
      NewRTC.prototype = OrigRTC.prototype;
      markNative(NewRTC, 'RTCPeerConnection');
      window.RTCPeerConnection = NewRTC;

      // 深度防线：无论通过 onicecandidate 属性、addEventListener 还是 setLocalDescription，
      // 所有 RTCIceCandidate.candidate / RTCSessionDescription.sdp 读取都经过 sanitize。
      try {
        var candDesc = Object.getOwnPropertyDescriptor(RTCIceCandidate.prototype, 'candidate');
        if (candDesc && candDesc.get) {
          var origCandGet = candDesc.get;
          Object.defineProperty(RTCIceCandidate.prototype, 'candidate', {
            configurable: true,
            get: function () { return sanitizeSdp(origCandGet.call(this)); }
          });
        }
      } catch (e) {}
      try {
        var sdpDesc = Object.getOwnPropertyDescriptor(RTCSessionDescription.prototype, 'sdp');
        if (sdpDesc && sdpDesc.get) {
          var origSdpGet = sdpDesc.get;
          Object.defineProperty(RTCSessionDescription.prototype, 'sdp', {
            configurable: true,
            get: function () { return sanitizeSdp(origSdpGet.call(this)); }
          });
        }
      } catch (e) {}
    }
  } catch (e) {}
}

/* ================= 地理位置（可选覆盖） ================= */
if (CFG.geolocation) {
  try {
    var geo = {
      getCurrentPosition: markNative(function getCurrentPosition(success) {
        if (success) setTimeout(function () {
          success({
            coords: {
              latitude: CFG.geolocation.latitude,
              longitude: CFG.geolocation.longitude,
              accuracy: CFG.geolocation.accuracy || 50,
              altitude: null, altitudeAccuracy: null, heading: null, speed: null
            },
            timestamp: Date.now()
          });
        }, 30);
      }, 'getCurrentPosition'),
      watchPosition: markNative(function watchPosition(success) {
        this.getCurrentPosition(success);
        return 1;
      }, 'watchPosition'),
      clearWatch: markNative(function clearWatch() {}, 'clearWatch')
    };
    Object.setPrototypeOf(geo, Geolocation.prototype);
    defProp(NavProto, 'geolocation', function () { return geo; });
  } catch (e) {}
}

/* ================= DOMRect 微噪声（防 ClientRects 指纹） ================= */
try {
  var origGBCR = Element.prototype.getBoundingClientRect;
  var newGBCR = function getBoundingClientRect() {
    var r = origGBCR.apply(this, arguments);
    var key = this.tagName + ':' + Math.round(r.width) + 'x' + Math.round(r.height);
    var rng = mulberry32((CFG.noise.domRect ^ hashStr(key)) >>> 0);
    var eps = (rng() - 0.5) * 0.02;
    var fake = {
      x: r.x + eps, y: r.y + eps,
      width: r.width, height: r.height,
      top: r.top + eps, right: r.right + eps,
      bottom: r.bottom + eps, left: r.left + eps,
      toJSON: function () { return { x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, right: this.right, bottom: this.bottom, left: this.left }; }
    };
    Object.setPrototypeOf(fake, DOMRect.prototype);
    return fake;
  };
  markNative(newGBCR, 'getBoundingClientRect');
  Element.prototype.getBoundingClientRect = newGBCR;
} catch (e) {}

})();`;
}

module.exports = { buildInjectionScript };
