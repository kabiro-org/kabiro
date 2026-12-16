/**
 * Zero-dependency protobuf wire decoder for OTLP/HTTP ExportTraceServiceRequest
 * (opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest).
 * Emits the standard OTLP/JSON shape expected by extractOtelTraces.
 */

const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_RESOURCE_SPANS = 64;
const MAX_SCOPE_SPANS = 64;
const MAX_SPANS = 500;
const MAX_ATTRIBUTES = 128;
const MAX_EVENTS = 64;
const MAX_ARRAY_ITEMS = 128;

class ProtoReader {
  offset = 0;
  constructor(
    readonly buf: Uint8Array,
    readonly end = buf.byteLength,
  ) {}

  get done() {
    return this.offset >= this.end;
  }

  varintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.offset < this.end) {
      const byte = this.buf[this.offset++] ?? 0;
      if (shift === 63n && byte > 0x01) throw new SyntaxError("Invalid protobuf varint");
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) throw new SyntaxError("Invalid protobuf varint");
    }
    throw new SyntaxError("Truncated protobuf varint");
  }

  varintNumber(): number {
    return Number(this.varintBigInt());
  }

  readTag(): { field: number; wire: number } {
    const raw = this.varintBigInt();
    if (raw <= 0n || raw > 0xffffffffn) throw new SyntaxError("Invalid protobuf field tag");
    const tag = Number(raw);
    return { field: tag >>> 3, wire: tag & 7 };
  }

  fixed64BigInt(): bigint {
    if (this.offset + 8 > this.end) throw new SyntaxError("Truncated protobuf fixed64");
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.offset, 8);
    this.offset += 8;
    return view.getBigUint64(0, true);
  }

  double(): number {
    if (this.offset + 8 > this.end) throw new SyntaxError("Truncated protobuf double");
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.offset, 8);
    this.offset += 8;
    return view.getFloat64(0, true);
  }

  bytes(): Uint8Array {
    const len = this.varintNumber();
    if (len < 0 || this.offset + len > this.end) throw new SyntaxError("Truncated protobuf bytes");
    const slice = this.buf.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  string(): string {
    return decoder.decode(this.bytes());
  }

  sub(): ProtoReader {
    const len = this.varintNumber();
    if (len < 0 || this.offset + len > this.end)
      throw new SyntaxError("Truncated protobuf message");
    const child = new ProtoReader(this.buf, this.offset + len);
    child.offset = this.offset;
    this.offset += len;
    return child;
  }

  skip(wireType: number) {
    if (wireType === 0) this.varintBigInt();
    else if (wireType === 1) this.offset += 8;
    else if (wireType === 2) {
      const len = this.varintNumber();
      if (len < 0) throw new SyntaxError("Invalid protobuf length");
      this.offset += len;
    } else if (wireType === 5) this.offset += 4;
    else throw new SyntaxError(`Unsupported protobuf wire type ${wireType}`);
    if (this.offset > this.end) throw new SyntaxError("Protobuf field exceeds bounds");
  }
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  return out;
}

function decodeRepeatedSub(
  r: ProtoReader,
  targetField: number,
  maxItems: number,
  decodeItem: (sub: ProtoReader) => Record<string, unknown>,
): Record<string, unknown>[] {
  const values: Record<string, unknown>[] = [];
  while (!r.done) {
    const { field, wire } = r.readTag();
    if (field === targetField && wire === 2 && values.length < maxItems) {
      values.push(decodeItem(r.sub()));
    } else {
      r.skip(wire);
    }
  }
  return values;
}

function decodeAnyValue(r: ProtoReader, depth = 0): Record<string, unknown> {
  if (depth > 8) throw new SyntaxError("OTLP protobuf nesting limit exceeded");
  const out: Record<string, unknown> = {};
  while (!r.done) {
    const { field, wire } = r.readTag();
    switch (field) {
      case 1:
        if (wire === 2) out["stringValue"] = r.string();
        else r.skip(wire);
        break;
      case 2:
        if (wire === 0) out["boolValue"] = r.varintBigInt() !== 0n;
        else r.skip(wire);
        break;
      case 3:
        if (wire === 0) out["intValue"] = BigInt.asIntN(64, r.varintBigInt()).toString();
        else r.skip(wire);
        break;
      case 4:
        if (wire === 1) out["doubleValue"] = r.double();
        else r.skip(wire);
        break;
      case 5:
        if (wire === 2)
          out["arrayValue"] = {
            values: decodeRepeatedSub(r.sub(), 1, MAX_ARRAY_ITEMS, (s) =>
              decodeAnyValue(s, depth + 1),
            ),
          };
        else r.skip(wire);
        break;
      case 6:
        if (wire === 2)
          out["kvlistValue"] = {
            values: decodeRepeatedSub(r.sub(), 1, MAX_ATTRIBUTES, (s) =>
              decodeKeyValue(s, depth + 1),
            ),
          };
        else r.skip(wire);
        break;
      case 7:
        if (wire === 2) out["bytesValue"] = Buffer.from(r.bytes()).toString("base64");
        else r.skip(wire);
        break;
      default:
        r.skip(wire);
    }
  }
  return out;
}

function decodeKeyValue(r: ProtoReader, depth = 0): Record<string, unknown> {
  let key = "";
  let value: Record<string, unknown> = {};
  while (!r.done) {
    const { field, wire } = r.readTag();
    if (field === 1 && wire === 2) key = r.string();
    else if (field === 2 && wire === 2) value = decodeAnyValue(r.sub(), depth);
    else r.skip(wire);
  }
  return { key, value };
}

function decodeEvent(r: ProtoReader): Record<string, unknown> {
  let timeUnixNano = "0";
  let name = "";
  const attributes: Record<string, unknown>[] = [];
  while (!r.done) {
    const { field, wire } = r.readTag();
    if (field === 1 && wire === 1) timeUnixNano = r.fixed64BigInt().toString();
    else if (field === 2 && wire === 2) name = r.string();
    else if (field === 3 && wire === 2 && attributes.length < MAX_ATTRIBUTES)
      attributes.push(decodeKeyValue(r.sub()));
    else r.skip(wire);
  }
  return { timeUnixNano, name, attributes };
}

function decodeStatus(r: ProtoReader): Record<string, unknown> {
  let message = "";
  let code = 0;
  while (!r.done) {
    const { field, wire } = r.readTag();
    if (field === 2 && wire === 2) message = r.string();
    else if (field === 3 && wire === 0) code = r.varintNumber();
    else r.skip(wire);
  }
  return { message, code };
}

function decodeSpanField(
  r: ProtoReader,
  field: number,
  wire: number,
  span: Record<string, unknown>,
  attrs: Record<string, unknown>[],
  events: Record<string, unknown>[],
) {
  if (field === 1 && wire === 2) span["traceId"] = toHex(r.bytes());
  else if (field === 2 && wire === 2) span["spanId"] = toHex(r.bytes());
  else if (field === 4 && wire === 2) span["parentSpanId"] = toHex(r.bytes());
  else if (field === 5 && wire === 2) span["name"] = r.string();
  else if (field === 6 && wire === 0) span["kind"] = r.varintNumber();
  else if (field === 7 && wire === 1) span["startTimeUnixNano"] = r.fixed64BigInt().toString();
  else if (field === 8 && wire === 1) span["endTimeUnixNano"] = r.fixed64BigInt().toString();
  else if (field === 9 && wire === 2 && attrs.length < MAX_ATTRIBUTES)
    attrs.push(decodeKeyValue(r.sub()));
  else if (field === 11 && wire === 2 && events.length < MAX_EVENTS)
    events.push(decodeEvent(r.sub()));
  else if (field === 15 && wire === 2) span["status"] = decodeStatus(r.sub());
  else r.skip(wire);
}

function decodeSpan(r: ProtoReader): Record<string, unknown> {
  const attrs: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  const span: Record<string, unknown> = { attributes: attrs, events };
  while (!r.done) {
    const { field, wire } = r.readTag();
    decodeSpanField(r, field, wire, span, attrs, events);
  }
  return span;
}

function decodeResource(r: ProtoReader): Record<string, unknown> {
  const attributes: Record<string, unknown>[] = [];
  while (!r.done) {
    const { field, wire } = r.readTag();
    if (field === 1 && wire === 2 && attributes.length < MAX_ATTRIBUTES)
      attributes.push(decodeKeyValue(r.sub()));
    else r.skip(wire);
  }
  return { attributes };
}

const MAX_TOTAL_SPANS = 500;

function decodeScopeSpans(r: ProtoReader, budget: { spans: number }): Record<string, unknown> {
  const spans: Record<string, unknown>[] = [];
  while (!r.done) {
    const { field, wire } = r.readTag();
    if (field === 2 && wire === 2 && spans.length < MAX_SPANS && budget.spans > 0) {
      budget.spans -= 1;
      spans.push(decodeSpan(r.sub()));
    } else r.skip(wire);
  }
  return { spans };
}

function decodeResourceSpans(r: ProtoReader, budget: { spans: number }): Record<string, unknown> {
  let resource: Record<string, unknown> = { attributes: [] };
  const scopeSpans: Record<string, unknown>[] = [];
  while (!r.done) {
    const { field, wire } = r.readTag();
    if (field === 1 && wire === 2) resource = decodeResource(r.sub());
    else if (field === 2 && wire === 2 && scopeSpans.length < MAX_SCOPE_SPANS && budget.spans > 0)
      scopeSpans.push(decodeScopeSpans(r.sub(), budget));
    else r.skip(wire);
  }
  return { resource, scopeSpans };
}

export function decodeOtlpTracesProtobuf(bytes: Uint8Array): {
  resourceSpans: Record<string, unknown>[];
} {
  const reader = new ProtoReader(bytes);
  const resourceSpans: Record<string, unknown>[] = [];
  const budget = { spans: MAX_TOTAL_SPANS };
  while (!reader.done) {
    const { field, wire } = reader.readTag();
    if (field === 1 && wire === 2 && resourceSpans.length < MAX_RESOURCE_SPANS && budget.spans > 0)
      resourceSpans.push(decodeResourceSpans(reader.sub(), budget));
    else reader.skip(wire);
  }
  return { resourceSpans };
}
