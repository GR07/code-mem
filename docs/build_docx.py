"""把 docs/项目说明.md 渲染成 docs/项目说明.docx（中文排版）。

用法：python docs/build_docx.py
改完 Markdown 后重跑一次即可；依赖 python-docx。
"""

import io
import re
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

HERE = Path(__file__).resolve().parent
SRC = HERE / '项目说明.md'
DST = HERE / '项目说明.docx'

BODY_CN = '宋体'
HEAD_CN = '微软雅黑'
MONO = 'Consolas'

BOLD_RE = re.compile(r'(\*\*.+?\*\*)')
CODE_RE = re.compile(r'(`[^`]+`)')
TABLE_SEP_RE = re.compile(r'^\|[\s:\-|]+\|$')

USABLE_CM = 16.2


def set_run_font(run, latin, east_asia, size=None, bold=None, color=None):
    run.font.name = latin
    run.font.bold = bold
    if size is not None:
        run.font.size = Pt(size)
    if color is not None:
        run.font.color.rgb = color
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn('w:rFonts'))
    if rfonts is None:
        rfonts = OxmlElement('w:rFonts')
        rpr.append(rfonts)
    rfonts.set(qn('w:ascii'), latin)
    rfonts.set(qn('w:hAnsi'), latin)
    rfonts.set(qn('w:eastAsia'), east_asia)


def add_segments(paragraph, text, size=10.5, bold=False, color=None):
    """行内：`code` 变等宽，其余按正文。"""
    for part in CODE_RE.split(text):
        if not part:
            continue
        if part.startswith('`') and part.endswith('`') and len(part) > 2:
            run = paragraph.add_run(part[1:-1])
            set_run_font(run, MONO, BODY_CN, size - 1, bold, color)
        else:
            run = paragraph.add_run(part)
            set_run_font(run, BODY_CN, BODY_CN, size, bold, color)


def add_inline(paragraph, text, size=10.5, bold=False, color=None):
    """行内：**粗体**（内部仍可含 `code`），再递归处理 code。"""
    for token in BOLD_RE.split(text):
        if not token:
            continue
        if token.startswith('**') and token.endswith('**') and len(token) > 4:
            add_segments(paragraph, token[2:-2], size, True, color)
        else:
            add_segments(paragraph, token, size, bold, color)


def shade(element, hex_fill):
    """element 可以是 w:tc、w:pPr 或段落元素。"""
    if element.tag == qn('w:tc'):
        pr = element.get_or_add_tcPr()
    elif element.tag == qn('w:pPr'):
        pr = element
    else:
        pr = element.get_or_add_pPr()
    shd = OxmlElement('w:shd')
    shd.set(qn('w:val'), 'clear')
    shd.set(qn('w:color'), 'auto')
    shd.set(qn('w:fill'), hex_fill)
    pr.append(shd)


def split_row(line):
    line = line.strip()
    if line.startswith('|'):
        line = line[1:]
    if line.endswith('|'):
        line = line[:-1]
    cells = re.split(r'(?<!\\)\|', line)
    return [c.strip().replace('\\|', '|') for c in cells]


def set_col_widths(table, widths_cm):
    table.autofit = False
    for column, width in zip(table.columns, widths_cm):
        column.width = Cm(width)
    for row in table.rows:
        for cell, width in zip(row.cells, widths_cm):
            cell.width = Cm(width)


def repeat_header(table):
    tr_pr = table.rows[0]._tr.get_or_add_trPr()
    tr_pr.append(OxmlElement('w:tblHeader'))


def no_split_rows(table):
    """禁止单行跨页断开：宁可整行挪到下一页。"""
    for row in table.rows:
        tr_pr = row._tr.get_or_add_trPr()
        tr_pr.append(OxmlElement('w:cantSplit'))


def setup_styles(doc):
    normal = doc.styles['Normal']
    normal.font.name = BODY_CN
    normal.font.size = Pt(10.5)
    normal.element.rPr.rFonts.set(qn('w:eastAsia'), BODY_CN)

    for name, size, color in (('Heading 1', 16, RGBColor(0x1F, 0x38, 0x64)),
                              ('Heading 2', 12.5, RGBColor(0x2E, 0x50, 0x84))):
        style = doc.styles[name]
        style.font.name = HEAD_CN
        style.font.size = Pt(size)
        style.font.bold = True
        style.font.color.rgb = color
        rpr = style.element.get_or_add_rPr()
        rfonts = rpr.find(qn('w:rFonts'))
        if rfonts is None:
            rfonts = OxmlElement('w:rFonts')
            rpr.append(rfonts)
        rfonts.set(qn('w:eastAsia'), HEAD_CN)
        rfonts.set(qn('w:ascii'), HEAD_CN)
        rfonts.set(qn('w:hAnsi'), HEAD_CN)


def add_page_number_footer(section):
    p = section.footer.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = p.add_run('码忆 CodeMem 项目说明 ｜ 第 ')
    set_run_font(run, BODY_CN, BODY_CN, 8.5, False, RGBColor(0x7F, 0x7F, 0x7F))
    field = OxmlElement('w:fldSimple')
    field.set(qn('w:instr'), 'PAGE')
    p._element.append(field)
    run2 = p.add_run(' 页')
    set_run_font(run2, BODY_CN, BODY_CN, 8.5, False, RGBColor(0x7F, 0x7F, 0x7F))


def build():
    lines = io.open(SRC, encoding='utf-8').read().split('\n')

    doc = Document()
    setup_styles(doc)

    section = doc.sections[0]
    section.page_height = Cm(29.7)
    section.page_width = Cm(21.0)
    section.top_margin = Cm(2.2)
    section.bottom_margin = Cm(2.2)
    section.left_margin = Cm(2.4)
    section.right_margin = Cm(2.4)
    add_page_number_footer(section)

    i = 0
    number_counter = 0
    last_was_number = False

    while i < len(lines):
        line = lines[i]

        if not line.strip():
            i += 1
            continue

        # 代码块
        if line.startswith('```'):
            last_was_number = False
            i += 1
            code_lines = []
            while i < len(lines) and not lines[i].startswith('```'):
                code_lines.append(lines[i])
                i += 1
            i += 1
            p = doc.add_paragraph()
            pf = p.paragraph_format
            pf.left_indent = Cm(0.4)
            pf.space_before = Pt(4)
            pf.space_after = Pt(6)
            pf.line_spacing = 1.15
            shade(p._element.get_or_add_pPr(), 'F4F5F7')
            for idx, code in enumerate(code_lines):
                run = p.add_run(code)
                set_run_font(run, MONO, BODY_CN, 8.5)
                if idx != len(code_lines) - 1:
                    run.add_break()
            continue

        # 表格
        if line.startswith('|') and i + 1 < len(lines) and TABLE_SEP_RE.match(lines[i + 1].strip()):
            last_was_number = False
            header = split_row(line)
            i += 2
            rows = []
            while i < len(lines) and lines[i].startswith('|'):
                rows.append(split_row(lines[i]))
                i += 1
            table = doc.add_table(rows=len(rows) + 1, cols=len(header))
            table.style = 'Table Grid'
            table.alignment = WD_TABLE_ALIGNMENT.CENTER
            for c, cell_text in enumerate(header):
                cell = table.rows[0].cells[c]
                cell.text = ''
                add_inline(cell.paragraphs[0], cell_text, size=9, bold=True)
                shade(cell._tc, 'E8EDF5')
            for r, row in enumerate(rows):
                for c in range(len(header)):
                    value = row[c] if c < len(row) else ''
                    cell = table.rows[r + 1].cells[c]
                    cell.text = ''
                    add_inline(cell.paragraphs[0], value, size=9)
            repeat_header(table)
            no_split_rows(table)
            if len(header) == 2:
                set_col_widths(table, [3.8, USABLE_CM - 3.8])
            elif len(header) == 3:
                set_col_widths(table, [3.6, 6.2, USABLE_CM - 9.8])
            elif len(header) == 4:
                set_col_widths(table, [2.4, 5.2, 3.4, USABLE_CM - 11.0])
            spacer = doc.add_paragraph()
            spacer.paragraph_format.space_after = Pt(2)
            spacer.paragraph_format.line_spacing = 0.6
            continue

        # 标题
        if line.startswith('# '):
            last_was_number = False
            p = doc.add_paragraph()
            p.paragraph_format.space_after = Pt(10)
            run = p.add_run(line[2:].strip())
            set_run_font(run, HEAD_CN, HEAD_CN, 22, True, RGBColor(0x1F, 0x38, 0x64))
            i += 1
            continue
        if line.startswith('## '):
            last_was_number = False
            h = doc.add_heading(level=1)
            h.paragraph_format.space_before = Pt(16)
            h.paragraph_format.space_after = Pt(8)
            run = h.add_run(line[3:].strip())
            set_run_font(run, HEAD_CN, HEAD_CN, 16, True, RGBColor(0x1F, 0x38, 0x64))
            i += 1
            continue
        if line.startswith('### '):
            last_was_number = False
            h = doc.add_heading(level=2)
            h.paragraph_format.space_before = Pt(12)
            h.paragraph_format.space_after = Pt(6)
            run = h.add_run(line[4:].strip())
            set_run_font(run, HEAD_CN, HEAD_CN, 12.5, True, RGBColor(0x2E, 0x50, 0x84))
            i += 1
            continue

        # 分隔线
        if line.strip() == '---':
            i += 1
            continue

        # 引用
        if line.startswith('> '):
            last_was_number = False
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Cm(0.6)
            p.paragraph_format.space_after = Pt(6)
            add_inline(p, line[2:].strip(), size=10, color=RGBColor(0x59, 0x59, 0x59))
            i += 1
            continue

        # 无序列表
        bullet = re.match(r'^(\s*)-\s+(.*)$', line)
        if bullet:
            last_was_number = False
            p = doc.add_paragraph(style='List Bullet')
            p.paragraph_format.space_after = Pt(2)
            add_inline(p, bullet.group(2).strip())
            i += 1
            continue

        # 有序列表：手工编号 + 悬挂缩进，避免 Word 的 List Number 跨段落续号
        numbered = re.match(r'^(\s*)\d+\.\s+(.*)$', line)
        if numbered:
            if not last_was_number:
                number_counter = 0
            number_counter += 1
            last_was_number = True
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Cm(0.8)
            p.paragraph_format.first_line_indent = Cm(-0.45)
            p.paragraph_format.space_after = Pt(3)
            run = p.add_run('%d. ' % number_counter)
            set_run_font(run, BODY_CN, BODY_CN, 10.5)
            add_inline(p, numbered.group(2).strip())
            i += 1
            continue

        # 普通段落：合并连续行
        last_was_number = False
        chunk = [line.strip()]
        i += 1
        while i < len(lines):
            nxt = lines[i]
            if (not nxt.strip() or nxt.startswith('#') or nxt.startswith('```')
                    or nxt.startswith('|') or nxt.startswith('> ')
                    or nxt.strip() == '---' or re.match(r'^\s*-\s+', nxt)
                    or re.match(r'^\s*\d+\.\s+', nxt)):
                break
            chunk.append(nxt.strip())
            i += 1
        joined = ''
        for part in chunk:
            if joined and re.match(r'[A-Za-z0-9]', part[0]) and re.match(r'[A-Za-z0-9]', joined[-1]):
                joined += ' ' + part
            else:
                joined += part
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(6)
        p.paragraph_format.line_spacing = 1.4
        add_inline(p, joined)

    doc.save(DST)
    print('saved', DST.name)


if __name__ == '__main__':
    build()
