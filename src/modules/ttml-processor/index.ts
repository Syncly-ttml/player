import {
	TranslationOutputMode,
	translationOutputModeAtom,
} from "$/modules/settings/states";
import { isPunctuationOnly } from "$/modules/segmentation/utils/Transliteration/TransliterationUtils";
import { globalStore } from "$/states/store.ts";
import type {
	LyricLine as AppLyricLine,
	LyricWord as AppLyricWord,
	TTMLLyric as AppTTMLLyric,
	TTMLMetadata as AppTTMLMetadata,
} from "$/types/ttml";
import type {
	AmllLyricLine,
	AmllLyricResult,
	AmllLyricWord,
	AmllMetadata,
	AmllToTtmlOptions,
	GeneratorConfig,
	JsError,
	TTMLResult,
	TtmlToAmllOptions,
} from "./types";
import {
	amllToTtml as rawAmllToTtml,
	amllToTtmlResult as rawAmllToTtmlResult,
	generateTtml as rawGenerateTtml,
	parseTtml as rawParseTtml,
	ttmlResultToAmll as rawTtmlResultToAmll,
	ttmlToAmll as rawTtmlToAmll,
} from "./wasm/ttml_processor_wasm";

//#region 类型定义
export type Result<T> =
	| { success: true; data: T }
	| { success: false; error: JsError };

/** 需要在导入时剔除的元数据键 */
const IGNORED_METADATA_KEYS = new Set(["timingMode", "language"]);

/** 导入时需要重命名的元数据键 */
const RENAMED_METADATA_KEYS: Record<string, string> = {
	songwriters: "songwriter",
	title: "musicName",
};

/** 导出时需要重命名的元数据键 */
const EXPORT_RENAMED_METADATA_KEYS: Record<string, string> = {
	songwriter: "songwriters",
};
//#endregion

//#region 生成器配置
/**
 * 根据首选项中的翻译输出方式，生成默认的 TTML 生成器配置
 *
 * - {@link TranslationOutputMode.AppleMusic}：逐行翻译/音译写入 `<iTunesMetadata>`
 * - {@link TranslationOutputMode.Amll}：逐行翻译/音译写入为内嵌的
 *   `x-translation` / `x-roman`
 */
export function getDefaultGeneratorConfig(): Partial<GeneratorConfig> {
	return {
		useAppleFormatRules:
			globalStore.get(translationOutputModeAtom) ===
			TranslationOutputMode.AppleMusic,
	};
}

/**
 * 将调用方传入的生成器配置与首选项中的默认配置合并
 *
 * 调用方显式指定的字段优先于首选项
 */
function withDefaultGeneratorConfig(
	config?: Partial<GeneratorConfig>,
): Partial<GeneratorConfig> {
	return { ...getDefaultGeneratorConfig(), ...config };
}
//#endregion

//#region 底层 API
/**
 * 解析 TTML 字符串为 TTMLResult
 * @param ttmlContent 原始 TTML 文本
 * @returns Result 包含 TTMLResult
 */
export function parseTTML(ttmlContent: string): Result<TTMLResult> {
	return rawParseTtml(ttmlContent) as Result<TTMLResult>;
}

/**
 * 将解析后的 TTML 结构体生成为 TTML 字符串
 * @param result TTMLResult 数据模型
 * @param config TTML 生成器配置
 * @returns Result 包含生成的 TTML 字符串
 */
export function generateTTML(
	result: TTMLResult,
	config?: Partial<GeneratorConfig>,
): Result<string> {
	return rawGenerateTtml(result, config) as Result<string>;
}
//#endregion

//#region AMLL 转换相关
interface TtmlWhitespaceSlot {
	beforeWordIndex: number;
	word: string;
}

interface TtmlWordEdgeWhitespace {
	leading: string;
	trailing: string;
}

interface TtmlWhitespaceRow {
	isBG: boolean;
	timedWordCount: number;
	slots: TtmlWhitespaceSlot[];
	wordEdgeWhitespace: TtmlWordEdgeWhitespace[];
}

function getXmlLocalName(element: Element): string {
	return element.localName || element.tagName.split(":").pop() || element.tagName;
}

function getXmlAttributeByLocalName(
	element: Element,
	target: string,
): string | null {
	const direct = element.getAttribute(target);
	if (direct !== null) return direct;

	for (const attribute of Array.from(element.attributes)) {
		if (
			attribute.localName === target ||
			attribute.name === target ||
			attribute.name.endsWith(`:${target}`)
		) {
			return attribute.value;
		}
	}
	return null;
}

/**
 * Collect the legacy parser's whitespace text nodes and timed-span edge spaces.
 *
 * The Rust/WASM parser may drop leading whitespace, discard formatting
 * whitespace between spans, and normalize horizontal separators before
 * appending them to the preceding word. We keep the original text from the
 * XML DOM, then replace only those edge spaces in the WASM result. All parsing,
 * metadata, translations, romanization and lyric optimization remain upstream.
 * Standalone whitespace nodes receive the same adjacent-word timing interval
 * as in the previous TypeScript parser.
 */
function collectTtmlWhitespaceRows(ttmlContent: string): TtmlWhitespaceRow[] {
	if (typeof DOMParser === "undefined") return [];

	let document: XMLDocument;
	try {
		document = new DOMParser().parseFromString(ttmlContent, "application/xml");
	} catch {
		return [];
	}
	if (document.getElementsByTagName("parsererror").length > 0) return [];

	const rows: TtmlWhitespaceRow[] = [];
	const paragraphs = Array.from(document.getElementsByTagNameNS("*", "p"));

	const collectRow = (
		container: Element,
		isBG: boolean,
	): TtmlWhitespaceRow => {
		const slots: TtmlWhitespaceSlot[] = [];
		const wordEdgeWhitespace: TtmlWordEdgeWhitespace[] = [];
		let wordIndex = 0;

		for (const node of Array.from(container.childNodes)) {
			if (node.nodeType === Node.TEXT_NODE) {
				const text = node.textContent ?? "";
				if (text.length > 0 && text.trim().length === 0) {
					slots.push({ beforeWordIndex: wordIndex, word: text });
				}
				continue;
			}
			if (node.nodeType !== Node.ELEMENT_NODE) continue;

			const child = node as Element;
			if (getXmlLocalName(child) !== "span") continue;
			// Translation, romanization and nested background rows are handled by
			// the upstream parser and must not be counted as timed lyric words.
			if (getXmlAttributeByLocalName(child, "role")) continue;

			if (!child.getAttribute("begin") || !child.getAttribute("end")) continue;
			const text = child.textContent ?? "";
			if (text.trim().length === 0) {
				wordEdgeWhitespace.push({ leading: text, trailing: "" });
			} else {
				wordEdgeWhitespace.push({
					leading: text.match(/^\s+/)?.[0] ?? "",
					trailing: text.match(/\s+$/)?.[0] ?? "",
				});
			}
			wordIndex++;
		}

		return { isBG, timedWordCount: wordIndex, slots, wordEdgeWhitespace };
	};

	for (const paragraph of paragraphs) {
		const mainRow = collectRow(paragraph, false);
		rows.push(mainRow);

		const backgroundRows: TtmlWhitespaceRow[] = [];
		for (const node of Array.from(paragraph.childNodes)) {
			if (node.nodeType !== Node.ELEMENT_NODE) continue;
			const child = node as Element;
			if (
				getXmlLocalName(child) !== "span" ||
				getXmlAttributeByLocalName(child, "role") !== "x-bg"
			) {
				continue;
			}
			backgroundRows.push(collectRow(child, true));
		}

		// The upstream WASM processor merges x-bg spans from the same <p> into
		// one background row. Merge their whitespace slots with matching word
		// offsets so the compatibility data follows that upstream structure.
		if (backgroundRows.length > 0) {
			const combinedBackgroundRow: TtmlWhitespaceRow = {
				isBG: true,
				timedWordCount: 0,
				slots: [],
				wordEdgeWhitespace: [],
			};
			for (const backgroundRow of backgroundRows) {
				combinedBackgroundRow.slots.push(
					...backgroundRow.slots.map((slot) => ({
						...slot,
						beforeWordIndex:
							slot.beforeWordIndex + combinedBackgroundRow.timedWordCount,
					})),
				);
				combinedBackgroundRow.wordEdgeWhitespace.push(
					...backgroundRow.wordEdgeWhitespace,
				);
				combinedBackgroundRow.timedWordCount += backgroundRow.timedWordCount;
			}
			rows.push(combinedBackgroundRow);
		}
	}

	return rows;
}

function matchesWhitespaceRow(
	line: AmllLyricLine,
	row: TtmlWhitespaceRow,
): boolean {
	// Word timestamps may be adjusted by upstream optimization, so fallback
	// matching uses the stable row kind and timed-word count instead.
	return line.isBG === row.isBG && line.words.length === row.timedWordCount;
}

/**
 * 便捷方法，将 TTML 字符串转换并降级为 AMLL 所使用的较简单的结构
 * @param ttmlContent 原始 TTML 文本
 * @param options 提取时的语言首选项
 * @returns Result 包含 AmllLyricResult
 *
 * Convert with the upstream WASM parser, then restore the exact whitespace
 * text nodes and timed-span edge whitespace preserved by the legacy parser.
 */
export function ttmlToAmll(
	ttmlContent: string,
	options?: Partial<TtmlToAmllOptions>,
): Result<AmllLyricResult> {
	const result = rawTtmlToAmll(ttmlContent, options) as Result<AmllLyricResult>;
	if (!result.success) return result;

	const whitespaceRows = collectTtmlWhitespaceRows(ttmlContent);
	const upstreamLines = result.data.lyricLines;
	// The current WASM parser emits the main row followed by its x-bg rows,
	// which mirrors the paragraph traversal above. Prefer this positional map
	// because upstream lyric optimization can adjust word timestamps after
	// parsing, making exact timestamp matching unreliable.
	const rowsMatchUpstreamOrder =
		whitespaceRows.length === upstreamLines.length &&
		whitespaceRows.every(
			(row, index) =>
				row.isBG === upstreamLines[index].isBG &&
				row.timedWordCount === upstreamLines[index].words.length,
		);
	const usedWhitespaceRows = new Set<number>();
	const processedLyricLines = upstreamLines.map((line, lineIndex) => {
		const whitespaceRowIndex = rowsMatchUpstreamOrder
			? lineIndex
			: whitespaceRows.findIndex(
					(row, index) =>
						!usedWhitespaceRows.has(index) && matchesWhitespaceRow(line, row),
				);
		const whitespaceRow =
			whitespaceRowIndex >= 0 ? whitespaceRows[whitespaceRowIndex] : undefined;
		if (whitespaceRowIndex >= 0) usedWhitespaceRows.add(whitespaceRowIndex);

		const whitespaceByWordIndex = new Map<number, TtmlWhitespaceSlot[]>();
		for (const slot of whitespaceRow?.slots ?? []) {
			const beforeWordIndex = Math.min(slot.beforeWordIndex, line.words.length);
			const existing = whitespaceByWordIndex.get(beforeWordIndex) ?? [];
			existing.push(slot);
			whitespaceByWordIndex.set(beforeWordIndex, existing);
		}

		const newWords: AmllLyricWord[] = [];
		for (let wordIndex = 0; wordIndex <= line.words.length; wordIndex++) {
			for (const slot of whitespaceByWordIndex.get(wordIndex) ?? []) {
				const previousWord = line.words
					.slice(0, wordIndex)
					.reverse()
					.find((candidate) => candidate.word.trim().length > 0);
				const nextWord = line.words
					.slice(wordIndex)
					.find((candidate) => candidate.word.trim().length > 0);
				const whitespaceStart =
					previousWord?.endTime ?? nextWord?.startTime ?? line.startTime;
				const whitespaceEnd = Math.max(
					whitespaceStart,
					nextWord?.startTime ?? previousWord?.endTime ?? line.endTime,
				);
				newWords.push({
					startTime: whitespaceStart,
					endTime: whitespaceEnd,
					word: slot.word,
				});
			}

			if (wordIndex >= line.words.length) continue;
			const sourceWord = line.words[wordIndex];
			const edgeWhitespace = whitespaceRow?.wordEdgeWhitespace[wordIndex];
			const word: AmllLyricWord = edgeWhitespace
				? {
					...sourceWord,
					word: `${edgeWhitespace.leading}${sourceWord.word
						.replace(/^\s+/, "")
						.replace(/\s+$/, "")}${edgeWhitespace.trailing}`,
				}
				: sourceWord;
			const trailingSpaceMatch = word.word.match(/(\s+)$/);

			if (trailingSpaceMatch && word.word !== trailingSpaceMatch[0]) {
				const spaces = trailingSpaceMatch[0];
				const pureWord = word.word.slice(0, -spaces.length);
				newWords.push({ ...word, word: pureWord });

				const nextWord = line.words[wordIndex + 1];
				const whitespaceStart = word.endTime;
				const whitespaceEnd = Math.max(
					whitespaceStart,
					nextWord?.startTime ?? word.endTime,
				);
				newWords.push({
					startTime: whitespaceStart,
					endTime: whitespaceEnd,
					word: spaces,
				});
			} else {
				newWords.push(word);
			}
		}

		return {
			...line,
			words: newWords,
		};
	});

	return {
		success: true,
		data: {
			...result.data,
			lyricLines: processedLyricLines,
			metadata: result.data.metadata
				.filter((meta) => !IGNORED_METADATA_KEYS.has(meta.key))
				.map((meta) => ({
					...meta,
					key: RENAMED_METADATA_KEYS[meta.key] ?? meta.key,
				})),
		},
	};
}

/**
 * 将编辑器内部的单个歌词单词降级为 AMLL 简化结构
 *
 * 会丢弃 `id`、`romanWarning` 等编辑器专用字段
 */
function normalizeExportWord(word: AppLyricWord): AmllLyricWord {
	const validRuby = word.ruby?.filter((rubyWord) => {
		const text = rubyWord.word.trim();
		return text.length > 0 && !isPunctuationOnly(text);
	});

	return {
		startTime: word.startTime,
		endTime: word.endTime,
		word: word.word,
		romanWord: word.romanWord,
		obscene: word.obscene,
		emptyBeat: word.emptyBeat,
		ruby: validRuby?.length ? validRuby : undefined,
	};
}

/**
 * 将编辑器内部的单行歌词降级为 AMLL 简化结构
 *
 * 会丢弃 `id`、`ignoreSync`、`endTimeLink` 等编辑器专用字段
 */
function normalizeExportLine(line: AppLyricLine): AmllLyricLine {
	return {
		words: line.words.map(normalizeExportWord),
		translatedLyric: line.translatedLyric,
		romanLyric: line.romanLyric,
		isBG: line.isBG,
		isDuet: line.isDuet,
		startTime: line.startTime,
		endTime: line.endTime,
	};
}

/**
 * 将编辑器内部的元数据降级为 AMLL 简化结构
 */
function normalizeExportMetadata(metadata: AppTTMLMetadata[]): AmllMetadata[] {
	return metadata.map((meta) => ({
		key: EXPORT_RENAMED_METADATA_KEYS[meta.key] ?? meta.key,
		value: [...meta.value],
	}));
}

/**
 * 将编辑器内部使用的 `TTMLLyric` 结构转换为 AMLL 所使用的较简单的结构
 * @param ttmlLyric 编辑器内部的歌词数据
 * @returns AmllLyricResult 结构
 */
export function ttmlLyricToAmllResult(
	ttmlLyric: AppTTMLLyric,
): AmllLyricResult {
	return {
		lyricLines: ttmlLyric.lyricLines.map(normalizeExportLine),
		metadata: normalizeExportMetadata(ttmlLyric.metadata),
	};
}

function postProcessLyricLines(amllResult: AmllLyricResult): AmllLyricResult {
	return {
		...amllResult,
		lyricLines: amllResult.lyricLines.map((line) => ({
			...line,
			startTime: Math.round(line.startTime),
			endTime: Math.round(line.endTime),
			words: line.words.map((word) => {
				const processedWord: AmllLyricWord = {
					...word,
					startTime: Math.round(word.startTime),
					endTime: Math.round(word.endTime),
					ruby: word.ruby
						? word.ruby.map((r) => ({
								...r,
								startTime: Math.round(r.startTime),
								endTime: Math.round(r.endTime),
							}))
						: undefined,
				};

				if (processedWord.emptyBeat == null || processedWord.emptyBeat === 0) {
					processedWord.emptyBeat = undefined;
				}

				if (!processedWord.romanWord || processedWord.romanWord.trim() === "") {
					processedWord.romanWord = undefined;
				}

				return processedWord;
			}),
		})),
	};
}

/**
 * 判断给定的歌词是否为逐行歌词
 *
 * 如果所有非背景人声的歌词行都只有一个音节，则判定为逐行歌词
 */
export function isLineTimingLyrics(
	lyric: AmllLyricResult | AppTTMLLyric,
): boolean {
	const nonBgLines = lyric.lyricLines.filter((line) => !line.isBG);
	return (
		nonBgLines.length > 0 && nonBgLines.every((line) => line.words.length === 1)
	);
}

/**
 * 便捷方法，将 AMLL 格式的歌词和元数据生成为 TTML 字符串
 *
 * 会对文本进行规范化，例如清理空格、移除背景人声括号等
 * @param amllResult AMLL 结构体数据
 * @param options 语言配置
 * @param config TTML 生成器配置
 * @returns Result 包含生成的 TTML 字符串
 */
export function amllToTTML(
	amllResult: AmllLyricResult,
	options?: Partial<AmllToTtmlOptions>,
	config?: Partial<GeneratorConfig>,
): Result<string> {
	const processedAmllResult = postProcessLyricLines(amllResult);
	const lineTiming = isLineTimingLyrics(amllResult);
	return rawAmllToTtml(
		processedAmllResult,
		options,
		withDefaultGeneratorConfig({
			lineTiming,
			...config,
		}),
	) as Result<string>;
}

/**
 * 工具方法，将复杂的 TTMLResult 结构降级为 AMLL 所使用的较简单的数据结构
 * @param ttmlResult 复杂的 TTMLResult 数据树
 * @param options 提取时的语言首选项
 * @returns Result 包含 AmllLyricResult
 */
export function ttmlResultToAmll(
	ttmlResult: TTMLResult,
	options?: Partial<TtmlToAmllOptions>,
): Result<AmllLyricResult> {
	return rawTtmlResultToAmll(ttmlResult, options) as Result<AmllLyricResult>;
}

/**
 * 工具方法，将 AMLL 格式的歌词和元数据转换为 TTMLResult 结构
 *
 * 会对文本进行规范化，例如清理空格、移除背景人声括号等
 * @param amllResult AMLL 结构体数据
 * @param options 语言配置
 * @returns Result 包含 TTMLResult
 */
export function amllToTTMLResult(
	amllResult: AmllLyricResult,
	options?: Partial<AmllToTtmlOptions>,
): Result<TTMLResult> {
	const processedAmllResult = postProcessLyricLines(amllResult);
	return rawAmllToTtmlResult(
		processedAmllResult,
		options,
	) as Result<TTMLResult>;
}
//#endregion
