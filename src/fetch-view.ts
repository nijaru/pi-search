import type { FetchedContent } from "./contracts";
import { SafeFetchError } from "./fetch-errors";

export const DEFAULT_MAX_LENGTH = 8_000;
/** Character request bound aligned with the hard output byte bound below. */
export const MAX_FETCH_LENGTH = 32_000;
export const MAX_FETCH_OFFSET = MAX_FETCH_LENGTH * 100;
const MAX_OUTPUT_BYTES = 32_000;

interface View {
	readonly offset: number;
	readonly maxLength: number;
	readonly find?: string;
}

export function pageContent(extracted: FetchedContent, request: View): FetchedContent {
	if (request.find !== undefined) return findPassages(extracted, request.find, request);
	const text = extracted.content;
	let offset = request.offset;
	if (isLowSurrogate(text.charCodeAt(offset))) offset++;
	const end = safeSliceEnd(text, Math.min(text.length, offset + request.maxLength));
	if (end === offset && offset < text.length) {
		throw new SafeFetchError({ kind: "invalidRequest", message: "This character requires a maxLength of at least 2 UTF-16 units" });
	}
	const content = boundUtf8(text.slice(offset, end), MAX_OUTPUT_BYTES);
	const consumed = offset + content.length;
	const more = consumed < text.length;
	const truncated = more || consumed < (extracted.totalCharacters ?? text.length);
	return {
		...extracted, content, offset, truncated,
		...(more ? { nextOffset: consumed } : {}),
		...(more && !offset && extracted.outputFormat === "markdown" ? { sections: outline(text) } : {}),
		warnings: truncated ? [...extracted.warnings, {
			code: "truncated", message: more ? "Content was truncated to the configured output bound" : "Content was truncated at the maximum paging offset",
		}] : extracted.warnings,
	};
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

/** Keep a slice boundary out of the middle of a UTF-16 surrogate pair. */
export function safeSliceEnd(value: string, end: number): number {
	return end > 0 && end < value.length && isHighSurrogate(value.charCodeAt(end - 1)) && isLowSurrogate(value.charCodeAt(end)) ? end - 1 : end;
}

function boundUtf8(value: string, maxBytes: number): string {
	if (new TextEncoder().encode(value).byteLength <= maxBytes) return value;
	let low = 0;
	let high = value.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (new TextEncoder().encode(value.slice(0, middle)).byteLength <= maxBytes) low = middle;
		else high = middle - 1;
	}
	return value.slice(0, safeSliceEnd(value, low));
}

export function validateFind(find: string | undefined, maxLength: number): string | undefined {
	if (find === undefined) return;
	if (typeof find !== "string" || !find.trim() || find.length > 256 || find.length > maxLength) {
		throw new SafeFetchError({ kind: "invalidRequest", message: "find must be nonblank, at most 256 characters and fit within maxLength" });
	}
	return find;
}

/** Scan only as far as the last requested heading. Offsets always refer to the original extraction. */
function* headings(text: string) {
	let fence = "";
	for (let start = 0; start < text.length;) {
		const newline = text.indexOf("\n", start);
		const line = text.slice(start, newline < 0 ? text.length : newline);
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (fence) {
			if (marker?.[1]?.startsWith(fence) && !line.slice(marker[0].length).trim()) fence = "";
		} else if (marker && (marker[1]!.startsWith("~") || !line.slice(marker[0].length).includes("`"))) fence = marker[1]!;
		else if (/^ {0,3}#{1,4}[ \t]+\S/.test(line)) yield { offset: start, title: boundUtf8(line.trim().slice(0, 81), 80) };
		if (newline < 0) break;
		start = newline + 1;
	}
}

function outline(text: string): string[] {
	const sections: string[] = [];
	for (const { offset, title } of headings(text)) {
		if (sections.length === 12) { sections.push("…"); break; }
		sections.push(`@${offset} ${title}`);
	}
	return sections;
}

/** Literal Unicode matching preserves source indices even when lowercasing would change length. */
function findPassages(source: FetchedContent, find: string, { offset, maxLength }: View): FetchedContent {
	const text = source.content;
	const pattern = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
	pattern.lastIndex = offset;
	const ranges: { start: number; end: number; hit: number }[] = [];
	// Leave room for passage labels and the tool's URL/continuation envelope, even for UTF-8 text.
	let remaining = Math.min(maxLength, 4_000);
	let nextOffset: number | undefined;
	for (let match; (match = pattern.exec(text));) {
		const hit = match.index, after = pattern.lastIndex;
		if (hit < offset) continue;
		const previous = ranges.at(-1);
		if (previous && after <= previous.end) continue;
		const merge = previous && hit - previous.end <= 240;
		if (merge ? after - previous.end > remaining : ranges.length === 8 || remaining < find.length) {
			nextOffset = hit;
			break;
		}
		const before = Math.min(240, Math.floor((remaining - find.length) / 2));
		let start = merge ? previous.end : Math.max(offset, hit - before);
		if (start < hit && isLowSurrogate(text.charCodeAt(start))) start++;
		const end = safeSliceEnd(text, Math.min(text.length, after + 360, start + remaining));
		remaining -= end - start;
		if (merge) previous.end = end;
		else ranges.push({ start, end, hit });
	}
	const index = ranges.length && source.outputFormat === "markdown" ? headings(text) : undefined;
	let section = "", next = index?.next();
	const content = ranges.map(({ start, end, hit }) => {
		while (next && !next.done && next.value.offset <= hit) {
			section = ` ${next.value.title}`;
			next = index?.next();
		}
		return `[@${start}${section}]\n${text.slice(start, end)}`;
	}).join("\n\n");
	return {
		...source, find, content, offset, nextOffset, truncated: nextOffset !== undefined || source.truncated,
		warnings: source.truncated ? [...source.warnings, { code: "partial", message: "Find searched only the retained extraction prefix" }] : source.warnings,
	};
}
