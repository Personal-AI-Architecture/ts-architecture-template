/** Keep exact JSON numbers at the Memory boundary on runtimes without JSON.rawJSON. */
class ExactDecimal {
  constructor(readonly source: string) {}
}

export function isExactJsonNumber(value: unknown): value is bigint | ExactDecimal {
  return typeof value === "bigint" || value instanceof ExactDecimal;
}

function normalizedNumber(source: string): string {
  const [coefficient, exponent = "0"] = source.toLowerCase().split("e");
  const negative = coefficient.startsWith("-");
  const [integer, fraction = ""] = (negative ? coefficient.slice(1) : coefficient).split(".");
  const significant = (integer + fraction).replace(/^0+/, "");
  if (!significant) return "0";
  const digits = significant.replace(/0+$/, "");
  return (negative ? "-" : "") + digits + "e" + String(
    BigInt(exponent) - BigInt(fraction.length) + BigInt(significant.length - digits.length)
  );
}

const numberToken = /"(?:[^"\\]|\\.)*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

export function parseMemoryJson(text: string): any {
  // Validate the original input before replacing numbers, including adjacent
  // tokens that could otherwise be turned into a legal quoted value.
  const ordinary = JSON.parse(text);
  let marker = "\u0000paa-number";
  const tokens = text.matchAll(numberToken);
  // The marker cannot be confused with a literal JSON string, including one
  // that represents the same text via character escapes.
  const strings = new Set<string>();
  const numbers: { start: number; end: number; value: bigint | ExactDecimal }[] = [];
  for (const match of tokens) {
    const source = match[1];
    if (source === undefined) {
      strings.add(JSON.parse(match[0]));
      continue;
    }
    const converted = Number(source);
    let value: bigint | ExactDecimal | undefined;
    if (/^-?\d+$/.test(source)) {
      if (!Number.isSafeInteger(converted)) value = BigInt(source);
    } else if (!Number.isFinite(converted) ||
               normalizedNumber(source) !== normalizedNumber(String(converted))) {
      value = new ExactDecimal(source);
    }
    if (value !== undefined) numbers.push({ start: match.index!, end: match.index! + source.length, value });
  }
  if (!numbers.length) return ordinary;
  while ([...strings].some(value => value.startsWith(marker))) marker += "_";
  const parts: string[] = [];
  let cursor = 0;
  for (const [index, number] of numbers.entries()) {
    parts.push(text.slice(cursor, number.start), JSON.stringify(marker + index));
    cursor = number.end;
  }
  parts.push(text.slice(cursor));
  return JSON.parse(parts.join(""), (_key, value) =>
    typeof value === "string" && value.startsWith(marker) ? numbers[Number(value.slice(marker.length))].value : value);
}

export function stringifyMemoryJson(value: unknown, space?: number): string {
  const exact: string[] = [];
  const strings = new Set<string>();
  function track(_key: string, item: unknown): unknown {
    if (typeof item === "string") strings.add(item);
    if (!isExactJsonNumber(item)) return item;
    exact.push(typeof item === "bigint" ? item.toString() : item.source);
    return `\u0000paa-number${exact.length - 1}`;
  }
  let output = JSON.stringify(value, track, space);
  if (!exact.length) return output;
  // An ordinary value may equal a placeholder. Re-run with a prefix absent
  // from all ordinary strings. Property names are left alone below.
  let marker = "\u0000paa-number";
  if ([...strings].some(item => item.startsWith(marker))) {
    do { marker += "_"; } while ([...strings].some(item => item.startsWith(marker)));
    exact.length = 0;
    output = JSON.stringify(value, (_key, item) => {
      if (!isExactJsonNumber(item)) return item;
      return marker + (exact.push(typeof item === "bigint" ? item.toString() : item.source) - 1);
    }, space);
  }
  return output.replace(/"(?:[^"\\]|\\.)*"(\s*:)?/g, (token, property) => {
    if (property) return token;
    const decoded = JSON.parse(token) as string;
    return decoded.startsWith(marker) ? exact[Number(decoded.slice(marker.length))] : token;
  });
}
