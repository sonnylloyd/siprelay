import { NgMessage, NgValue } from "./types";

/** Bounded NG dictionary codec. No prototype assignments, arbitrary nesting or trailing data. */
export function encode(value: NgValue): Buffer {
  if (typeof value === "string") {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes]);
  }
  if (typeof value === "number" && Number.isSafeInteger(value))
    return Buffer.from(`i${value}e`);
  if (Array.isArray(value))
    return Buffer.concat([
      Buffer.from("l"),
      ...value.map(encode),
      Buffer.from("e"),
    ]);
  if (value && typeof value === "object")
    return Buffer.concat([
      Buffer.from("d"),
      ...Object.keys(value)
        .sort()
        .flatMap((key) => [encode(key), encode(value[key])]),
      Buffer.from("e"),
    ]);
  throw new Error("Invalid NG value");
}
export function decode(bytes: Buffer): NgMessage {
  if (bytes.length > 65507) throw new Error("NG response too large");
  let offset = 0,
    items = 0;
  const parse = (depth: number): NgValue => {
    if (depth > 12 || ++items > 4096 || offset >= bytes.length)
      throw new Error("Invalid NG response");
    const start = bytes[offset++];
    if (start === 105) {
      const end = bytes.indexOf(101, offset),
        text = bytes.subarray(offset, end).toString();
      if (
        end < 0 ||
        !/^(?:0|-?[1-9][0-9]*)$/.test(text) ||
        !Number.isSafeInteger(Number(text))
      )
        throw new Error("Invalid NG integer");
      offset = end + 1;
      return Number(text);
    }
    if (start === 108 || start === 100) {
      const list: NgValue[] = [],
        dictionary: NgMessage = Object.create(null);
      while (bytes[offset] !== 101) {
        const value = parse(depth + 1);
        if (start === 108) list.push(value);
        else {
          if (
            typeof value !== "string" ||
            Object.prototype.hasOwnProperty.call(dictionary, value)
          )
            throw new Error("Invalid NG dictionary");
          dictionary[value] = parse(depth + 1);
        }
      }
      offset++;
      return start === 108 ? list : dictionary;
    }
    offset--;
    const end = bytes.indexOf(58, offset),
      size = bytes.subarray(offset, end).toString();
    if (
      end < 0 ||
      !/^(?:0|[1-9][0-9]*)$/.test(size) ||
      Number(size) > bytes.length - end - 1
    )
      throw new Error("Invalid NG string");
    offset = end + 1 + Number(size);
    return bytes.subarray(end + 1, offset).toString();
  };
  const result = parse(0);
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    offset !== bytes.length
  )
    throw new Error("Invalid NG envelope");
  return result;
}
