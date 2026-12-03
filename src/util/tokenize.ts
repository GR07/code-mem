/**
 * 分词器：BM25 与 Mock 向量共用。
 *
 * 中文没有天然空格，直接用空格切会把整句当成一个词。这里用 Node 内置的
 * `Intl.Segmenter` 做词级切分（不需要外部分词库），再补两类 token：
 *
 * 1. 英文/数字型号整体（如 `qwen3.7-plus`、`text-embedding-v4`），分词器容易切碎；
 * 2. 中文二元组（bigram），因为词级分词对专有名词（人名、产品名）经常切不对，
 *    二元组能兜住这类召回。
 */

const segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' })

/** 是否属于 CJK 统一表意文字区。 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** 高频虚词：对检索没有区分度，进索引只会稀释 BM25 权重。 */
const STOPWORDS = new Set([
  '的', '了', '和', '是', '在', '有', '为', '对', '等', '就', '都', '而', '及', '与',
  '着', '或', '一个', '我们', '你们', '他们', '这个', '那个', '可以', '进行', '以及',
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'is', 'are', 'be', 'in', 'on', 'for', 'with',
  'this', 'that', 'it', 'as', 'by', 'at', 'from',
])

/** 把连续的 CJK 字符切成二元组。 */
function cjkBigrams(text: string): string[] {
  const out: string[] = []
  let run: string[] = []
  const flush = (): void => {
    if (run.length >= 2) {
      for (let i = 0; i + 1 < run.length; i++) out.push(`${run[i]}${run[i + 1]}`)
    }
    run = []
  }
  for (const ch of text) {
    if (CJK.test(ch)) run.push(ch)
    else flush()
  }
  flush()
  return out
}

/**
 * 把一段文本切成检索用的 token 序列。
 *
 * 返回的数组允许重复（BM25 需要词频），调用方不要先去重。
 *
 * @param text 原文
 * @returns token 列表（小写）
 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens: string[] = []

  for (const segment of segmenter.segment(lower)) {
    if (!segment.isWordLike) continue
    const word = segment.segment.trim()
    if (word.length === 0) continue
    if (CJK.test(word)) {
      if (word.length >= 2) tokens.push(word)
    } else if (/^[a-z0-9][a-z0-9.+-]*$/.test(word)) {
      if (word.length >= 2 || /\d/.test(word)) tokens.push(word)
    }
  }

  // 型号类整体 token：qwen3.7-plus / text-embedding-v4 / gpt-4o
  for (const match of lower.matchAll(/[a-z][a-z0-9]*(?:[._+-][a-z0-9]+)+/g)) {
    tokens.push(match[0])
  }

  tokens.push(...cjkBigrams(lower))

  return tokens.filter((token) => !STOPWORDS.has(token))
}
