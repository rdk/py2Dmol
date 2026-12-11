// The BinaryCIF decoder. FORK SOURCE, not a generated file: it began as
// tools/sync_bcif_lite.py's wrap of bcif-lite 0.1.0 (MIT License,
// https://github.com/rdk/bcif-lite, commit 0b827ad, dist/bcif-lite.global.js)
// and has been edited here since (0bf4255, b08dc0f), so a fresh sync from
// bcif-lite would drop those edits. Edit it here, then run
// `python3 tools/sync_bcif_lite.py record --note "..."` and commit
// src/io/bcif.vendor.json with the change: the gate runs
// `tools/sync_bcif_lite.py verify`, which fails on an edit that manifest does
// not record.
function _py2dmolInitBcifLite() {
/* bcif-lite | MIT License | Derived in part from Mol* / CIFTools.js (MIT) */
"use strict";
var bcifLite = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/index.ts
  var index_exports = {};
  __export(index_exports, {
    BINARY_CIF_MIN_VERSION: () => BINARY_CIF_MIN_VERSION,
    FloatDataType: () => FloatDataType,
    IS_LITTLE_ENDIAN: () => IS_LITTLE_ENDIAN,
    IntDataType: () => IntDataType,
    ValueKind: () => ValueKind,
    createMsgPackState: () => createMsgPackState,
    decodeAsFloat32: () => decodeAsFloat32,
    decodeEncodedData: () => decodeEncodedData,
    decodeEncodedDataSteps: () => decodeEncodedDataSteps,
    decodeMsgPack: () => decodeMsgPack,
    decodeStringDictionary: () => decodeStringDictionary,
    flipByteOrder: () => flipByteOrder,
    parseBcif: () => parseBcif,
    parseMsgPackValue: () => parseMsgPackValue,
    readMsgPackArrayLength: () => readMsgPackArrayLength,
    readMsgPackMapLength: () => readMsgPackMapLength,
    skipMsgPackValue: () => skipMsgPackValue,
    toUint8Array: () => toUint8Array,
    viewNumericArray: () => viewNumericArray
  });

  // src/types.ts
  var BINARY_CIF_MIN_VERSION = [0, 3];
  var IntDataType = {
    Int8: 1,
    Int16: 2,
    Int32: 3,
    Uint8: 4,
    Uint16: 5,
    Uint32: 6
  };
  var FloatDataType = {
    Float32: 32,
    Float64: 33
  };
  var ValueKind = {
    Present: 0,
    NotPresent: 1,
    Unknown: 2
  };

  // src/binary.ts
  var IS_LITTLE_ENDIAN = new Uint16Array(new Uint8Array([18, 52]).buffer)[0] === 13330;
  function flipByteOrder(data, bytesPerElement) {
    const len = data.byteLength;
    const buffer = new ArrayBuffer(len);
    const out = new Uint8Array(buffer);
    for (let i = 0; i < len; i += bytesPerElement) {
      for (let j = 0; j < bytesPerElement; j++) {
        out[i + bytesPerElement - j - 1] = data[i + j];
      }
    }
    return buffer;
  }
  function toUint8Array(input) {
    if (input instanceof Uint8Array) {
      return input.constructor === Uint8Array ? input : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) {
      return new Uint8Array(input);
    }
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError("bcif-lite: expected Uint8Array, ArrayBuffer, or ArrayBufferView");
  }
  function alignedBuffer(data, byteSize) {
    if (!IS_LITTLE_ENDIAN) return flipByteOrder(data, byteSize);
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return copy.buffer;
  }
  function typedView(data, byteSize, Ctor) {
    const len = data.byteLength;
    if (len % byteSize !== 0) {
      throw new RangeError(`ByteArray length ${len} is not a multiple of element size ${byteSize}`);
    }
    if (IS_LITTLE_ENDIAN && data.byteOffset % byteSize === 0) {
      return new Ctor(data.buffer, data.byteOffset, len / byteSize);
    }
    return new Ctor(alignedBuffer(data, byteSize));
  }
  function viewNumericArray(data, type) {
    switch (type) {
      case IntDataType.Uint8:
        return data;
      case IntDataType.Int8:
        return new Int8Array(data.buffer, data.byteOffset, data.byteLength);
      case IntDataType.Int16:
        return typedView(data, 2, Int16Array);
      case IntDataType.Uint16:
        return typedView(data, 2, Uint16Array);
      case IntDataType.Int32:
        return typedView(data, 4, Int32Array);
      case IntDataType.Uint32:
        return typedView(data, 4, Uint32Array);
      case FloatDataType.Float32:
        return typedView(data, 4, Float32Array);
      case FloatDataType.Float64:
        return typedView(data, 8, Float64Array);
      default:
        throw new Error(`Unsupported BinaryCIF ByteArray type: ${String(type)}`);
    }
  }

  // src/decoder.ts
  var MAX_BCIF_ELEMENTS = 2500000;
  var MAX_BCIF_TOTAL_ELEMENTS = 50000000;
  var _defaultLimits = { maxElements: MAX_BCIF_ELEMENTS, maxTotalElements: MAX_BCIF_TOTAL_ELEMENTS, decodedElements: 0 };
  var _activeLimits = _defaultLimits;
  function withLimits(limits, fn) {
    const prev = _activeLimits;
    _activeLimits = limits || _defaultLimits;
    try {
      return fn();
    } finally {
      _activeLimits = prev;
    }
  }
  function assertBcifSize(n, label, trackTotal = true) {
    const lim = _activeLimits;
    if (!Number.isInteger(n) || n < 0 || n > lim.maxElements) {
      throw new Error(`bcif-lite: ${label} size (${n}) exceeds safe limit ${lim.maxElements}`);
    }
    if (trackTotal) {
      if (lim !== _defaultLimits && (lim.decodedElements + n) > lim.maxTotalElements) {
        throw new Error(`bcif-lite: cumulative decoded elements (${lim.decodedElements + n}) exceeds total budget ${lim.maxTotalElements}`);
      }
      if (lim !== _defaultLimits) lim.decodedElements += n;
    }
    return n;
  }
  function decodeEncodedData(data) {
    return decodeFused(data) ?? decodeEncodedDataSteps(data);
  }
  function decodeEncodedDataSteps(data) {
    return decodeChain(data, false);
  }
  function decodeChain(data, fuse) {
    let current = data.data;
    for (let i = data.encoding.length - 1; i >= 0; i--) {
      current = decodeStep(current, data.encoding[i], fuse);
    }
    return current;
  }
  function decodeStep(data, encoding, fuse) {
    switch (encoding.kind) {
      case "ByteArray":
        return viewNumericArray(data, encoding.type);
      case "FixedPoint":
        return fixedPoint(data, encoding);
      case "IntervalQuantization":
        return intervalQuantization(data, encoding);
      case "RunLength":
        return runLength(data, encoding);
      case "Delta":
        return delta(data, encoding);
      case "IntegerPacking":
        return integerPacking(data, encoding);
      case "StringArray":
        return stringArray(data, encoding, fuse);
    }
  }
  function makeIntArray(type, size) {
    assertBcifSize(size, "int array");
    switch (type) {
      case IntDataType.Int8:
        return new Int8Array(size);
      case IntDataType.Int16:
        return new Int16Array(size);
      case IntDataType.Int32:
        return new Int32Array(size);
      case IntDataType.Uint8:
        return new Uint8Array(size);
      case IntDataType.Uint16:
        return new Uint16Array(size);
      case IntDataType.Uint32:
        return new Uint32Array(size);
      default:
        return new Int32Array(size);
    }
  }
  function makeFloatArray(type, size) {
    assertBcifSize(size, "float array");
    return type === FloatDataType.Float32 ? new Float32Array(size) : new Float64Array(size);
  }
  function fixedPoint(data, encoding) {
    if (!Number.isFinite(encoding.factor) || encoding.factor === 0) {
      throw new Error(`bcif-lite: invalid FixedPoint factor (${encoding.factor})`);
    }
    const n = data.length;
    const output = makeFloatArray(encoding.srcType, n);
    const f = 1 / encoding.factor;
    for (let i = 0; i < n; i++) {
      output[i] = f * data[i];
    }
    return output;
  }
  function intervalQuantization(data, encoding) {
    const n = data.length;
    const output = makeFloatArray(encoding.srcType, n);
    const step = encoding.numSteps > 1 ? (encoding.max - encoding.min) / (encoding.numSteps - 1) : 0;
    const min = encoding.min;
    for (let i = 0; i < n; i++) {
      output[i] = min + step * data[i];
    }
    return output;
  }
  function runLength(data, encoding) {
    const size = assertBcifSize(encoding.srcSize, "RunLength.srcSize");
    const output = makeIntArray(encoding.srcType, size);
    let outIdx = 0;
    for (let i = 0, len = data.length; i + 1 < len && outIdx < size; i += 2) {
      const value = data[i];
      const count = data[i + 1];
      if (!(count > 0)) continue;
      const limit = Math.min(size - outIdx, count);
      for (let j = 0; j < limit; j++) {
        output[outIdx++] = value;
      }
    }
    return output;
  }
  function delta(data, encoding) {
    const n = data.length;
    const output = makeIntArray(encoding.srcType, n);
    if (!n) return data;
    output[0] = data[0] + (encoding.origin | 0);
    for (let i = 1; i < n; i++) {
      output[i] = data[i] + output[i - 1];
    }
    return output;
  }
  function integerPackingSigned(data, encoding) {
    const upperLimit = encoding.byteCount === 1 ? 127 : 32767;
    const lowerLimit = -upperLimit - 1;
    const n = data.length;
    const size = assertBcifSize(encoding.srcSize, "IntegerPacking.srcSize");
    const output = new Int32Array(size);
    let i = 0;
    let j = 0;
    while (i < n && j < size) {
      let value = 0;
      let t = data[i];
      while ((t === upperLimit || t === lowerLimit) && i + 1 < n) {
        value += t;
        i++;
        t = data[i];
      }
      value += t;
      output[j++] = value;
      i++;
    }
    return output;
  }
  function integerPackingUnsigned(data, encoding) {
    const upperLimit = encoding.byteCount === 1 ? 255 : 65535;
    const n = data.length;
    const size = assertBcifSize(encoding.srcSize, "IntegerPacking.srcSize");
    const output = new Int32Array(size);
    let i = 0;
    let j = 0;
    while (i < n && j < size) {
      let value = 0;
      let t = data[i];
      while (t === upperLimit && i + 1 < n) {
        value += t;
        i++;
        t = data[i];
      }
      value += t;
      output[j++] = value;
      i++;
    }
    return output;
  }
  function integerPacking(data, encoding) {
    if (data.length === encoding.srcSize) return data;
    return encoding.isUnsigned ? integerPackingUnsigned(data, encoding) : integerPackingSigned(data, encoding);
  }
  function stringArrayStrings(encoding, fuse) {
    const offsetData = { encoding: encoding.offsetEncoding, data: encoding.offsets };
    const offsets = fuse ? decodeEncodedData(offsetData) : decodeEncodedDataSteps(offsetData);
    const str = encoding.stringData;
    const strings = new Array(offsets.length);
    strings[0] = "";
    for (let i = 1, len = offsets.length; i < len; i++) {
      strings[i] = str.substring(offsets[i - 1], offsets[i]);
    }
    return strings;
  }
  function decodeStringDictionary(data) {
    if (data.encoding.length !== 1 || data.encoding[0].kind !== "StringArray") return void 0;
    const encoding = data.encoding[0];
    const values = stringArrayStrings(encoding, true);
    const raw = decodeEncodedData({ encoding: encoding.dataEncoding, data: data.data });
    const n = raw.length;
    const max = values.length;
    const indices = max <= 256 ? new Uint8Array(n) : max <= 65536 ? new Uint16Array(n) : new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const k = raw[i] + 1;
      if (!(k >= 0 && k < max)) return void 0;
      indices[i] = k;
    }
    return { indices, values };
  }
  function stringArray(data, encoding, fuse) {
    const strings = stringArrayStrings(encoding, fuse);
    const fused = fuse ? decodeFused({ encoding: encoding.dataEncoding, data }, strings) : void 0;
    if (fused) return fused;
    const indices = decodeEncodedDataSteps({ encoding: encoding.dataEncoding, data });
    const result = new Array(indices.length);
    for (let i = 0, len = indices.length; i < len; i++) {
      result[i] = strings[indices[i] + 1];
    }
    return result;
  }
  function decodeFused(data, lookup) {
    const encoding = data.encoding;
    let e = encoding.length - 1;
    const byteArray = encoding[e];
    if (e < 0 || byteArray.kind !== "ByteArray" || !(byteArray.type >= 1 && byteArray.type <= 6)) {
      return void 0;
    }
    e--;
    let packing;
    let rle;
    let deltaEnc;
    let scale;
    let steps = 0;
    if (e >= 0 && encoding[e].kind === "IntegerPacking") {
      packing = encoding[e--];
      steps++;
    }
    if (e >= 0 && encoding[e].kind === "RunLength") {
      rle = encoding[e--];
      steps++;
    }
    if (e >= 0 && encoding[e].kind === "Delta") {
      deltaEnc = encoding[e--];
      steps++;
    }
    if (e >= 0 && (encoding[e].kind === "FixedPoint" || encoding[e].kind === "IntervalQuantization")) {
      scale = encoding[e--];
      steps++;
    }
    if (e !== -1 || !lookup && steps < 2) return void 0;
    if (rle && rle.srcType !== IntDataType.Int32) return void 0;
    if (deltaEnc && deltaEnc.srcType !== IntDataType.Int32) return void 0;
    const src = viewNumericArray(data.data, byteArray.type);
    const n = src.length;
    const unpack = !!packing && n !== packing.srcSize;
    if (unpack) assertBcifSize(packing.srcSize, "IntegerPacking.srcSize", false);
    const m = unpack ? packing.srcSize : n;
    if (rle) assertBcifSize(rle.srcSize, "RunLength.srcSize", false);
    const count = rle ? rle.srcSize : m;
    if (!(count > 0)) return void 0;
    assertBcifSize(count, "fused count", false);
    if (scale && scale.kind === "FixedPoint" && (!Number.isFinite(scale.factor) || scale.factor === 0)) {
      throw new Error(`bcif-lite: invalid FixedPoint factor (${scale.factor})`);
    }
    const plan = {
      src,
      n,
      unpack,
      m,
      count,
      runLength: !!rle,
      delta: deltaEnc,
      upper: 0,
      lower: 0
    };
    if (packing) {
      plan.upper = packing.isUnsigned ? packing.byteCount === 1 ? 255 : 65535 : packing.byteCount === 1 ? 127 : 32767;
      plan.lower = packing.isUnsigned ? plan.upper : -plan.upper - 1;
    }
    if (lookup) return scale ? void 0 : fusedStrings(plan, lookup);
    if (!scale) return fusedNumbers(plan, makeIntArray(IntDataType.Int32, count), 0, 0, 0);
    if (scale.kind === "FixedPoint") {
      return fusedNumbers(plan, makeFloatArray(scale.srcType, count), 1, 1 / scale.factor, 0);
    }
    const iqStep = scale.numSteps > 1 ? (scale.max - scale.min) / (scale.numSteps - 1) : 0;
    return fusedNumbers(
      plan,
      makeFloatArray(scale.srcType, count),
      2,
      iqStep,
      scale.min
    );
  }
  function fusedNumbers(plan, out, kind, factor, min) {
    const { src, n, unpack, m, count, runLength: hasRle, upper, lower } = plan;
    const hasDelta = !!plan.delta;
    let acc = plan.delta ? plan.delta.origin | 0 : 0;
    let i = 0;
    let j = 0;
    let v = 0;
    let t = 0;
    if (hasRle) {
      for (let k = 0; k < m && j < count; ) {
        if (!unpack) v = src[i++];
        else if (i >= n) v = 0;
        else {
          for (v = 0, t = src[i]; t === upper || t === lower; t = src[++i]) v += t;
          v = i < n ? v + src[i++] | 0 : 0;
        }
        const value = v | 0;
        if (++k >= m) break;
        if (!unpack) v = src[i++];
        else if (i >= n) v = 0;
        else {
          for (v = 0, t = src[i]; t === upper || t === lower; t = src[++i]) v += t;
          v = i < n ? v + src[i++] | 0 : 0;
        }
        k++;
        for (let length = v; length > 0 && j < count; length--) {
          v = hasDelta ? acc = value + acc | 0 : value;
          out[j++] = kind === 0 ? v : kind === 1 ? factor * v : min + factor * v;
        }
      }
      for (; j < count; j++) {
        v = hasDelta ? acc : 0;
        out[j] = kind === 0 ? v : kind === 1 ? factor * v : min + factor * v;
      }
    } else {
      for (; j < count; j++) {
        if (!unpack) v = src[i++];
        else if (i >= n) v = 0;
        else {
          for (v = 0, t = src[i]; t === upper || t === lower; t = src[++i]) v += t;
          v = i < n ? v + src[i++] | 0 : 0;
        }
        if (hasDelta) v = acc = v + acc | 0;
        out[j] = kind === 0 ? v : kind === 1 ? factor * v : min + factor * v;
      }
    }
    return out;
  }
  function fusedStrings(plan, strings) {
    const { src, n, unpack, m, count, runLength: hasRle, upper, lower } = plan;
    const out = new Array(count);
    const hasDelta = !!plan.delta;
    let acc = plan.delta ? plan.delta.origin | 0 : 0;
    let i = 0;
    let j = 0;
    let v = 0;
    let t = 0;
    if (hasRle) {
      for (let k = 0; k < m && j < count; ) {
        if (!unpack) v = src[i++];
        else if (i >= n) v = 0;
        else {
          for (v = 0, t = src[i]; t === upper || t === lower; t = src[++i]) v += t;
          v = i < n ? v + src[i++] | 0 : 0;
        }
        const value = v | 0;
        if (++k >= m) break;
        if (!unpack) v = src[i++];
        else if (i >= n) v = 0;
        else {
          for (v = 0, t = src[i]; t === upper || t === lower; t = src[++i]) v += t;
          v = i < n ? v + src[i++] | 0 : 0;
        }
        k++;
        for (let length = v; length > 0 && j < count; length--) {
          v = hasDelta ? acc = value + acc | 0 : value;
          out[j++] = strings[v + 1];
        }
      }
      for (; j < count; j++) {
        v = hasDelta ? acc : 0;
        out[j] = strings[v + 1];
      }
    } else {
      for (; j < count; j++) {
        if (!unpack) v = src[i++];
        else if (i >= n) v = 0;
        else {
          for (v = 0, t = src[i]; t === upper || t === lower; t = src[++i]) v += t;
          v = i < n ? v + src[i++] | 0 : 0;
        }
        if (hasDelta) v = acc = v + acc | 0;
        out[j] = strings[v + 1];
      }
    }
    return out;
  }
  function decodeAsFloat32(data, nanOnInvalid = false) {
    const head = data.encoding[0];
    if ((head?.kind === "FixedPoint" || head?.kind === "IntervalQuantization") && head.srcType !== FloatDataType.Float32) {
      const rewritten = {
        encoding: [{ ...head, srcType: FloatDataType.Float32 }, ...data.encoding.slice(1)],
        data: data.data
      };
      return decodeEncodedData(rewritten);
    }
    const decoded = decodeEncodedData(data);
    if (decoded instanceof Float32Array) return decoded;
    if (Array.isArray(decoded)) {
      const out = new Float32Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) {
        const v = Number.parseFloat(decoded[i]);
        out[i] = Number.isNaN(v) ? (nanOnInvalid ? NaN : 0) : v;
      }
      return out;
    }
    return new Float32Array(decoded);
  }

  // src/msgpack.ts
  var utf8Decoder = null;
  function getUtf8Decoder() {
    if (!utf8Decoder) {
      utf8Decoder = (typeof TextDecoder === "function")
        ? new TextDecoder("utf-8", { ignoreBOM: true })
        : { decode(b) { return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8"); } };
    }
    return utf8Decoder;
  }
  function createMsgPackState(buffer, ext) {
    return {
      buffer,
      offset: 0,
      dataView: new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      ext
    };
  }
  function decodeMsgPack(buffer, ext) {
    const state = createMsgPackState(buffer, ext);
    return parseMsgPackValue(state);
  }
  function room(state, count, bytesPerItem) {
    const left = state.buffer.length - state.offset;
    if (count * bytesPerItem > left) {
      throw new Error(`truncated: ${count} item(s) at byte ${state.offset}, ${left} byte(s) left`);
    }
  }
  function readBin(state, length) {
    room(state, length, 1);
    const o = state.offset;
    const out = new Uint8Array(length);
    out.set(state.buffer.subarray(o, o + length));
    state.offset = o + length;
    return out;
  }
  function readExt(state, length) {
    room(state, 1 + length, 1);
    const o = state.offset;
    const type = state.dataView.getInt8(o);
    const payload = state.buffer.subarray(o + 1, o + 1 + length);
    state.offset = o + 1 + length;
    const decoded = state.ext?.(type, payload);
    return decoded !== void 0 ? decoded : { type, data: payload.slice() };
  }
  function readStr(state, length) {
    room(state, length, 1);
    if (length === 0) return "";
    const o = state.offset;
    const buf = state.buffer;
    if (length <= 32) {
      let isAscii = true;
      let out = "";
      for (let i = 0; i < length; i++) {
        const b = buf[o + i];
        if (b >= 128) {
          isAscii = false;
          break;
        }
        out += String.fromCharCode(b);
      }
      if (isAscii) {
        state.offset = o + length;
        return out;
      }
    }
    const value = getUtf8Decoder().decode(buf.subarray(o, o + length));
    state.offset = o + length;
    return value;
  }
  function readMap(state, length) {
    room(state, length, 2);
    const obj = {};
    for (let i = 0; i < length; i++) {
      const key = String(parseMsgPackValue(state));
      const val = parseMsgPackValue(state);
      if (key === "__proto__") {
        Object.defineProperty(obj, key, {
          value: val,
          enumerable: true,
          writable: true,
          configurable: true
        });
      } else {
        obj[key] = val;
      }
    }
    return obj;
  }
  function readArray(state, length) {
    room(state, length, 1);
    const out = [];
    for (let i = 0; i < length; i++) {
      out.push(parseMsgPackValue(state));
    }
    return out;
  }
  function readMsgPackMapLength(state) {
    room(state, 1, 1);
    const type = state.buffer[state.offset];
    if ((type & 240) === 128) {
      state.offset += 1;
      return type & 15;
    }
    if (type === 222) {
      state.offset += 1;
      room(state, 2, 1);
      const len = state.dataView.getUint16(state.offset);
      state.offset += 2;
      return len;
    }
    if (type === 223) {
      state.offset += 1;
      room(state, 4, 1);
      const len = state.dataView.getUint32(state.offset);
      state.offset += 4;
      return len;
    }
    throw new Error("Expected MessagePack map, got type 0x" + type.toString(16));
  }
  function readMsgPackArrayLength(state) {
    room(state, 1, 1);
    const type = state.buffer[state.offset];
    if ((type & 240) === 144) {
      state.offset += 1;
      return type & 15;
    }
    if (type === 220) {
      state.offset += 1;
      room(state, 2, 1);
      const len = state.dataView.getUint16(state.offset);
      state.offset += 2;
      return len;
    }
    if (type === 221) {
      state.offset += 1;
      room(state, 4, 1);
      const len = state.dataView.getUint32(state.offset);
      state.offset += 4;
      return len;
    }
    throw new Error("Expected MessagePack array, got type 0x" + type.toString(16));
  }
  function parseMsgPackValue(state) {
    if (state.offset >= state.buffer.length) {
      throw new Error(`truncated: no value at byte ${state.offset}`);
    }
    const type = state.buffer[state.offset];
    if ((type & 128) === 0) {
      state.offset += 1;
      return type;
    }
    if ((type & 240) === 128) {
      state.offset += 1;
      return readMap(state, type & 15);
    }
    if ((type & 240) === 144) {
      state.offset += 1;
      return readArray(state, type & 15);
    }
    if ((type & 224) === 160) {
      state.offset += 1;
      return readStr(state, type & 31);
    }
    if ((type & 224) === 224) {
      const val = state.dataView.getInt8(state.offset);
      state.offset += 1;
      return val;
    }
    state.offset += 1;
    switch (type) {
      case 192:
        return null;
      case 194:
        return false;
      case 195:
        return true;
      case 196: {
        room(state, 1, 1);
        const len = state.buffer[state.offset];
        state.offset += 1;
        return readBin(state, len);
      }
      case 197: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        return readBin(state, len);
      }
      case 198: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        return readBin(state, len);
      }
      case 202: {
        room(state, 4, 1);
        const val = state.dataView.getFloat32(state.offset);
        state.offset += 4;
        return val;
      }
      case 203: {
        room(state, 8, 1);
        const val = state.dataView.getFloat64(state.offset);
        state.offset += 8;
        return val;
      }
      case 204: {
        room(state, 1, 1);
        const val = state.buffer[state.offset];
        state.offset += 1;
        return val;
      }
      case 205: {
        room(state, 2, 1);
        const val = state.dataView.getUint16(state.offset);
        state.offset += 2;
        return val;
      }
      case 206: {
        room(state, 4, 1);
        const val = state.dataView.getUint32(state.offset);
        state.offset += 4;
        return val;
      }
      case 207: {
        room(state, 8, 1);
        const val = Number(state.dataView.getBigUint64(state.offset));
        state.offset += 8;
        return val;
      }
      case 208: {
        room(state, 1, 1);
        const val = state.dataView.getInt8(state.offset);
        state.offset += 1;
        return val;
      }
      case 209: {
        room(state, 2, 1);
        const val = state.dataView.getInt16(state.offset);
        state.offset += 2;
        return val;
      }
      case 210: {
        room(state, 4, 1);
        const val = state.dataView.getInt32(state.offset);
        state.offset += 4;
        return val;
      }
      case 211: {
        room(state, 8, 1);
        const val = Number(state.dataView.getBigInt64(state.offset));
        state.offset += 8;
        return val;
      }
      case 217: {
        room(state, 1, 1);
        const len = state.buffer[state.offset];
        state.offset += 1;
        return readStr(state, len);
      }
      case 218: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        return readStr(state, len);
      }
      case 219: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        return readStr(state, len);
      }
      case 220: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        return readArray(state, len);
      }
      case 221: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        return readArray(state, len);
      }
      case 222: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        return readMap(state, len);
      }
      case 223: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        return readMap(state, len);
      }
      case 212:
      case 213:
      case 214:
      case 215:
      case 216:
        return readExt(state, 1 << type - 212);
      case 199: {
        room(state, 1, 1);
        const len = state.buffer[state.offset];
        state.offset += 1;
        return readExt(state, len);
      }
      case 200: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        return readExt(state, len);
      }
      case 201: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        return readExt(state, len);
      }
    }
    throw new Error("Unknown MessagePack type 0x" + type.toString(16));
  }
  function skipMsgPackValue(state) {
    if (state.offset >= state.buffer.length) {
      throw new Error(`truncated: no value at byte ${state.offset}`);
    }
    const type = state.buffer[state.offset];
    if ((type & 128) === 0 || (type & 224) === 224) {
      state.offset += 1;
      return;
    }
    if ((type & 240) === 128) {
      state.offset += 1;
      skipValues(state, 2 * (type & 15));
      return;
    }
    if ((type & 240) === 144) {
      state.offset += 1;
      skipValues(state, type & 15);
      return;
    }
    if ((type & 224) === 160) {
      const len = type & 31;
      state.offset += 1;
      room(state, len, 1);
      state.offset += len;
      return;
    }
    state.offset += 1;
    switch (type) {
      case 192:
      case 194:
      case 195:
        return;
      case 196:
      case 217: {
        room(state, 1, 1);
        const len = state.buffer[state.offset];
        state.offset += 1;
        room(state, len, 1);
        state.offset += len;
        return;
      }
      case 197:
      case 218: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        room(state, len, 1);
        state.offset += len;
        return;
      }
      case 198:
      case 219: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        room(state, len, 1);
        state.offset += len;
        return;
      }
      case 204:
      case 208:
        room(state, 1, 1);
        state.offset += 1;
        return;
      case 205:
      case 209:
        room(state, 2, 1);
        state.offset += 2;
        return;
      case 202:
      case 206:
      case 210:
        room(state, 4, 1);
        state.offset += 4;
        return;
      case 203:
      case 207:
      case 211:
        room(state, 8, 1);
        state.offset += 8;
        return;
      case 220: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        skipValues(state, len);
        return;
      }
      case 221: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        skipValues(state, len);
        return;
      }
      case 222: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        skipValues(state, 2 * len);
        return;
      }
      case 223: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        skipValues(state, 2 * len);
        return;
      }
      case 212:
      case 213:
      case 214:
      case 215:
      case 216: {
        const need = 1 + (1 << type - 212);
        room(state, need, 1);
        state.offset += need;
        return;
      }
      case 199: {
        room(state, 1, 1);
        const len = state.buffer[state.offset];
        state.offset += 1;
        room(state, 1 + len, 1);
        state.offset += 1 + len;
        return;
      }
      case 200: {
        room(state, 2, 1);
        const len = state.dataView.getUint16(state.offset);
        state.offset += 2;
        room(state, 1 + len, 1);
        state.offset += 1 + len;
        return;
      }
      case 201: {
        room(state, 4, 1);
        const len = state.dataView.getUint32(state.offset);
        state.offset += 4;
        room(state, 1 + len, 1);
        state.offset += 1 + len;
        return;
      }
    }
    throw new Error("Unknown MessagePack type 0x" + type.toString(16));
  }
  function skipValues(state, count) {
    room(state, count, 1);
    for (let i = 0; i < count; i++) {
      skipMsgPackValue(state);
    }
  }

  // src/parser.ts
  function normalizeCategoryName(name) {
    const trimmed = name.startsWith("_") ? name.substring(1) : name;
    return trimmed.toLowerCase();
  }
  function stripLeadingUnderscore(name) {
    return name.startsWith("_") ? name.substring(1) : name;
  }
  function checkVersion(versionStr) {
    const m = String(versionStr || "").match(/^(\d+)\.(\d+)/);
    if (!m) {
      throw new Error(`Invalid BinaryCIF version header: ${String(versionStr)}`);
    }
    const major = Number(m[1]);
    const minor = Number(m[2]);
    if (major < BINARY_CIF_MIN_VERSION[0] || major === BINARY_CIF_MIN_VERSION[0] && minor < BINARY_CIF_MIN_VERSION[1]) {
      throw new Error(
        `Unsupported BinaryCIF version ${versionStr}; minimum required is ${BINARY_CIF_MIN_VERSION.join(".")}`
      );
    }
  }
  function unpackCategoryFiltered(state, wanted) {
    const mapLen = readMsgPackMapLength(state);
    let name;
    let rowCount = 0;
    let columns;
    for (let i = 0; i < mapLen; i++) {
      const key = String(parseMsgPackValue(state));
      if (key === "name") {
        name = String(parseMsgPackValue(state));
      } else if (key === "rowCount") {
        rowCount = Number(parseMsgPackValue(state));
      } else if (key === "columns") {
        if (name !== void 0 && !wanted.has(normalizeCategoryName(name))) {
          skipMsgPackValue(state);
        } else {
          columns = parseMsgPackValue(state);
        }
      } else {
        skipMsgPackValue(state);
      }
    }
    if (name === void 0 || !wanted.has(normalizeCategoryName(name))) {
      return void 0;
    }
    return {
      name,
      rowCount,
      columns: columns ?? []
    };
  }
  function unpackBlockFiltered(state, wanted) {
    const mapLen = readMsgPackMapLength(state);
    let header = "";
    const categories = [];
    for (let i = 0; i < mapLen; i++) {
      const key = String(parseMsgPackValue(state));
      if (key === "header") {
        header = String(parseMsgPackValue(state));
      } else if (key === "categories") {
        const catLen = readMsgPackArrayLength(state);
        for (let c = 0; c < catLen; c++) {
          const cat = unpackCategoryFiltered(state, wanted);
          if (cat) categories.push(cat);
        }
      } else {
        skipMsgPackValue(state);
      }
    }
    return { header, categories };
  }
  function unpackFileFiltered(bytes, wanted) {
    const state = createMsgPackState(bytes);
    const mapLen = readMsgPackMapLength(state);
    let version = "";
    let encoder = "";
    const dataBlocks = [];
    for (let i = 0; i < mapLen; i++) {
      const key = String(parseMsgPackValue(state));
      if (key === "version") {
        version = String(parseMsgPackValue(state));
      } else if (key === "encoder") {
        encoder = String(parseMsgPackValue(state));
      } else if (key === "dataBlocks") {
        const blockLen = readMsgPackArrayLength(state);
        for (let b = 0; b < blockLen; b++) {
          dataBlocks.push(unpackBlockFiltered(state, wanted));
        }
      } else {
        skipMsgPackValue(state);
      }
    }
    return { version, encoder, dataBlocks };
  }
  function isTypedNumberArray(v) {
    return ArrayBuffer.isView(v);
  }
  function toUint8Mask(raw) {
    if (raw instanceof Uint8Array) return raw;
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      out[i] = Number(raw[i]);
    }
    return out;
  }
  function decodeColumnState(column, rowCount) {
    const mask = column.mask ? toUint8Mask(decodeEncodedData(column.mask)) : void 0;
    if (mask && mask.length !== rowCount) {
      throw new Error(`bcif-lite: column ${column.name} mask length (${mask.length}) !== rowCount (${rowCount})`);
    }
    let hasMissing = false;
    if (mask) {
      for (let i = 0; i < mask.length; i++) {
        if (mask[i] !== ValueKind.Present) {
          hasMissing = true;
          break;
        }
      }
    }
    let dict;
    if (column.data.encoding[0]?.kind === "StringArray") {
      const rawDict = decodeStringDictionary(column.data);
      if (rawDict) {
        if (rawDict.indices.length !== rowCount) {
          throw new Error(`bcif-lite: column ${column.name} length (${rawDict.indices.length}) !== rowCount (${rowCount})`);
        }
        if (!hasMissing || !mask) {
          dict = rawDict;
        } else {
          let needsRemap = false;
          for (let i = 0; i < mask.length; i++) {
            if (mask[i] !== ValueKind.Present && rawDict.values[rawDict.indices[i]] !== "") {
              needsRemap = true;
              break;
            }
          }
          if (!needsRemap) {
            dict = { indices: rawDict.indices, values: rawDict.values, mask };
          } else {
            const indicesCopy = rawDict.indices.slice();
            for (let i = 0; i < mask.length; i++) {
              if (mask[i] !== ValueKind.Present) indicesCopy[i] = 0;
            }
            dict = { indices: indicesCopy, values: rawDict.values, mask };
          }
        }
      }
    }
    const data = dict ? [] : decodeEncodedData(column.data);
    if (!dict && (!data || data.length !== rowCount)) {
      throw new Error(`bcif-lite: column ${column.name} length (${data ? data.length : 0}) !== rowCount (${rowCount})`);
    }
    const isNumeric = dict ? false : isTypedNumberArray(data);
    return { data, mask, hasMissing, isNumeric, dict };
  }
  function createColumn(column, rowCount, limits) {
    let state;
    let cachedFloat32;
    let cachedFloat32Nan;
    let cachedStringArray;
    const ensureDecoded = () => state ?? (state = withLimits(limits, () => decodeColumnState(column, rowCount)));
    const head = column.data.encoding[0];
    const isQuantized = head?.kind === "FixedPoint" || head?.kind === "IntervalQuantization";
    const str = (row) => {
      const s = ensureDecoded();
      if (s.dict) return s.dict.values[s.dict.indices[row]];
      if (s.mask && s.mask[row] !== ValueKind.Present) return "";
      return s.isNumeric ? String(s.data[row]) : s.data[row];
    };
    const intVal = (row) => {
      const s = ensureDecoded();
      if (s.dict) {
        if (s.hasMissing && s.mask[row] !== ValueKind.Present) return 0;
        const v2 = Number.parseInt(s.dict.values[s.dict.indices[row]], 10);
        return Number.isNaN(v2) ? 0 : v2 | 0;
      }
      if (s.hasMissing && s.mask[row] !== ValueKind.Present) return 0;
      if (s.isNumeric) return s.data[row] | 0;
      const v = Number.parseInt(s.data[row], 10);
      return Number.isNaN(v) ? 0 : v | 0;
    };
    const floatVal = (row) => {
      const s = ensureDecoded();
      if (s.dict) {
        if (s.hasMissing && s.mask[row] !== ValueKind.Present) return 0;
        const v2 = Number.parseFloat(s.dict.values[s.dict.indices[row]]);
        return Number.isNaN(v2) ? 0 : v2;
      }
      if (s.hasMissing && s.mask[row] !== ValueKind.Present) return 0;
      if (s.isNumeric) return s.data[row];
      const v = Number.parseFloat(s.data[row]);
      return Number.isNaN(v) ? 0 : v;
    };
    const toStringArray = () => {
      const s = ensureDecoded();
      if (!s.isNumeric && !s.hasMissing && !s.dict) {
        return s.data;
      }
      if (cachedStringArray) return cachedStringArray;
      const out = new Array(rowCount);
      if (s.dict) {
        const { indices, values } = s.dict;
        for (let i = 0; i < rowCount; i++) out[i] = values[indices[i]];
      } else if (s.hasMissing) {
        const mask = s.mask;
        const arr = s.data;
        if (s.isNumeric) {
          for (let i = 0; i < rowCount; i++) out[i] = mask[i] === ValueKind.Present ? String(arr[i]) : "";
        } else {
          for (let i = 0; i < rowCount; i++) out[i] = mask[i] === ValueKind.Present ? arr[i] : "";
        }
      } else {
        const arr = s.data;
        for (let i = 0; i < rowCount; i++) out[i] = String(arr[i]);
      }
      cachedStringArray = out;
      return out;
    };
    const raw = () => {
      const s = ensureDecoded();
      if (s.dict) return toStringArray();
      if (!s.hasMissing) return s.data;
      if (s.isNumeric) {
        const src = s.data;
        const Ctor = src.constructor;
        const copy = new Ctor(rowCount);
        const mask = s.mask;
        for (let i = 0; i < rowCount; i++) {
          if (mask[i] === ValueKind.Present) copy[i] = src[i];
        }
        return copy;
      }
      return toStringArray();
    };
    const toFloat32Array = (nanOnInvalid = false) => {
      if (nanOnInvalid && cachedFloat32Nan) return cachedFloat32Nan;
      if (!nanOnInvalid && cachedFloat32) return cachedFloat32;
      if (isQuantized && head.srcType !== FloatDataType.Float32) {
        const f32 = withLimits(limits, () => decodeAsFloat32(column.data, nanOnInvalid));
        if (!f32 || f32.length !== rowCount) {
          throw new Error(`bcif-lite: column ${column.name} length (${f32 ? f32.length : 0}) !== rowCount (${rowCount})`);
        }
        const s2 = state ?? (column.mask ? ensureDecoded() : void 0);
        if (s2?.hasMissing && s2.mask) {
          const out2 = f32.slice();
          for (let i = 0; i < rowCount; i++) {
            if (s2.mask[i] !== ValueKind.Present) out2[i] = 0;
          }
          if (nanOnInvalid) cachedFloat32Nan = out2; else cachedFloat32 = out2;
          return out2;
        }
        if (nanOnInvalid) cachedFloat32Nan = f32; else cachedFloat32 = f32;
        return f32;
      }
      const s = ensureDecoded();
      if (s.isNumeric && !s.hasMissing && s.data instanceof Float32Array) {
        if (nanOnInvalid) cachedFloat32Nan = s.data; else cachedFloat32 = s.data;
        return s.data;
      }
      const out = new Float32Array(rowCount);
      if (s.dict) {
        const { indices, values } = s.dict;
        for (let i = 0; i < rowCount; i++) {
          if (!s.hasMissing || s.mask[i] === ValueKind.Present) {
            const v = Number.parseFloat(values[indices[i]]);
            out[i] = Number.isNaN(v) ? (nanOnInvalid ? NaN : 0) : v;
          }
        }
      } else if (s.isNumeric) {
        const src = s.data;
        if (!s.hasMissing) {
          out.set(src);
        } else {
          const mask = s.mask;
          for (let i = 0; i < rowCount; i++) {
            out[i] = mask[i] === ValueKind.Present ? src[i] : 0;
          }
        }
      } else {
        const src = s.data;
        for (let i = 0; i < rowCount; i++) {
          if (!s.hasMissing || s.mask[i] === ValueKind.Present) {
            const v = Number.parseFloat(src[i]);
            out[i] = Number.isNaN(v) ? (nanOnInvalid ? NaN : 0) : v;
          }
        }
      }
      if (nanOnInvalid) cachedFloat32Nan = out; else cachedFloat32 = out;
      return out;
    };
    const toFloat64Array = () => {
      const s = ensureDecoded();
      if (s.isNumeric && !s.hasMissing && s.data instanceof Float64Array) {
        return s.data;
      }
      const out = new Float64Array(rowCount);
      if (s.isNumeric) {
        const src = s.data;
        if (!s.hasMissing) {
          out.set(src);
        } else {
          const mask = s.mask;
          for (let i = 0; i < rowCount; i++) {
            out[i] = mask[i] === ValueKind.Present ? src[i] : 0;
          }
        }
      } else {
        for (let i = 0; i < rowCount; i++) out[i] = floatVal(i);
      }
      return out;
    };
    const toInt32Array = () => {
      const s = ensureDecoded();
      if (s.isNumeric && !s.hasMissing && s.data instanceof Int32Array) {
        return s.data;
      }
      const out = new Int32Array(rowCount);
      if (s.isNumeric) {
        const src = s.data;
        if (!s.hasMissing) {
          for (let i = 0; i < rowCount; i++) out[i] = src[i] | 0;
        } else {
          const mask = s.mask;
          for (let i = 0; i < rowCount; i++) {
            out[i] = mask[i] === ValueKind.Present ? src[i] | 0 : 0;
          }
        }
      } else {
        for (let i = 0; i < rowCount; i++) out[i] = intVal(i);
      }
      return out;
    };
    return {
      name: column.name,
      rowCount,
      encoding: column.data.encoding,
      hasMask: Boolean(column.mask),
      mask: () => ensureDecoded().mask,
      valueKind: (row) => {
        const m = ensureDecoded().mask;
        return m ? m[row] : ValueKind.Present;
      },
      raw,
      toFloat32Array,
      toFloat64Array,
      toInt32Array,
      toStringDictionary: () => ensureDecoded().dict,
      toStringArray,
      str,
      int: intVal,
      float: floatVal
    };
  }
  function createCategory(encoded, limits) {
    withLimits(limits, () => {
      assertBcifSize(Number(encoded.rowCount || 0), `category(${encoded.name}).rowCount`, false);
    });
    const exactMap = /* @__PURE__ */ Object.create(null);
    const lowerMap = /* @__PURE__ */ Object.create(null);
    const cache = /* @__PURE__ */ Object.create(null);
    const columnNames = [];
    for (let i = 0; i < encoded.columns.length; i++) {
      const col = encoded.columns[i];
      columnNames.push(col.name);
      exactMap[col.name] = col;
      lowerMap[col.name.toLowerCase()] = col;
    }
    return {
      name: stripLeadingUnderscore(encoded.name),
      rowCount: encoded.rowCount,
      columnNames,
      getColumn(name) {
        const existing = cache[name] ?? cache[name.toLowerCase()];
        if (existing) return existing;
        const col = exactMap[name] ?? lowerMap[name.toLowerCase()];
        if (!col) return void 0;
        const wrapped = createColumn(col, encoded.rowCount, limits);
        cache[name] = wrapped;
        cache[col.name] = wrapped;
        return wrapped;
      },
      readColumn(name) {
        const existing = cache[name] ?? cache[name.toLowerCase()];
        if (existing) return existing;
        const col = exactMap[name] ?? lowerMap[name.toLowerCase()];
        return col ? createColumn(col, encoded.rowCount, limits) : void 0;
      }
    };
  }
  function createBlock(encoded, limits) {
    const categories = /* @__PURE__ */ Object.create(null);
    const lowerMap = /* @__PURE__ */ Object.create(null);
    const categoryNames = [];
    for (let i = 0; i < encoded.categories.length; i++) {
      const cat = createCategory(encoded.categories[i], limits);
      categoryNames.push(cat.name);
      categories[cat.name] = cat;
      lowerMap[cat.name.toLowerCase()] = cat;
    }
    return {
      header: encoded.header,
      categoryNames,
      categories,
      getCategory(name) {
        const normalized = stripLeadingUnderscore(name);
        return categories[normalized] ?? lowerMap[normalized.toLowerCase()];
      }
    };
  }
  function parseBcif(input, options) {
    const bytes = toUint8Array(input);
    const maxElements = (options && typeof options.maxElements === "number" && options.maxElements > 0)
      ? (options.maxElements | 0)
      : Math.min(MAX_BCIF_ELEMENTS, Math.max(65536, bytes.byteLength * 128));
    const maxTotalElements = (options && typeof options.maxTotalElements === "number" && options.maxTotalElements > 0)
      ? (options.maxTotalElements | 0)
      : Math.min(MAX_BCIF_TOTAL_ELEMENTS, Math.max(1048576, bytes.byteLength * 1024));
    const limits = { maxElements, maxTotalElements, decodedElements: 0 };
    return withLimits(limits, () => {
      let wanted;
      if (options?.categories) {
        wanted = /* @__PURE__ */ new Set();
        for (const name of options.categories) {
          wanted.add(normalizeCategoryName(name));
        }
      }
      const unpacked = wanted ? unpackFileFiltered(bytes, wanted) : decodeMsgPack(bytes);
      if (!unpacked || !Array.isArray(unpacked.dataBlocks)) {
        throw new Error("Invalid BinaryCIF container: missing dataBlocks");
      }
      if (options?.checkVersion !== false) {
        checkVersion(unpacked.version);
      }
      const blocks = new Array(unpacked.dataBlocks.length);
      for (let i = 0; i < unpacked.dataBlocks.length; i++) {
        blocks[i] = createBlock(unpacked.dataBlocks[i], limits);
      }
      return {
        version: unpacked.version,
        encoder: unpacked.encoder ?? "",
        blocks
      };
    });
  }
  return __toCommonJS(index_exports);
})();
    return bcifLite;
}
const bcifLite = _py2dmolInitBcifLite();
if (typeof globalThis !== 'undefined') globalThis.bcifLite = bcifLite;
