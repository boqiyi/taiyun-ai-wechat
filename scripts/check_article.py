"""Read-only, offline checks for a standard Markdown WeChat article.

Supports ATX/setext headings, inline/reference links and images, fenced/indented
and inline code. Captions must be standalone lines beginning with 图注、图N、
图片说明、来源, or an italic line immediately following an image. Image alt text
never counts as body text. HTML/Obsidian media are not accepted as body images.
Only HTTP(S) URL syntax is checked; this command never verifies online access.
Bare URLs are parsed conservatively as ASCII; put Unicode URL paths inside a
Markdown link or <autolink> to distinguish them from adjoining Chinese prose.
Pillow is required to decode local images. No files or publication state are written.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path, PureWindowsPath
from urllib.parse import unquote, urlsplit


CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f\U00030000-\U000323af]")
REFERENCE = re.compile(r"^\s{0,3}\[([^\]]+)\]:\s*(.+)$")
ATX = re.compile(r"^\s{0,3}(#{1,6})(?:\s+|$)(.*)$")
CAPTION = re.compile(r"^(?:图注|图片说明|图片来源|来源|图\s*\d+)(?:\s|[：:｜|、.．])")
BARE_URL = re.compile(r"https?://[^\s<>\[\]\x80-\U0010ffff]+", re.IGNORECASE)
COVER_FILENAME = re.compile(r"(?:^|[^a-z0-9])cover(?:[^a-z0-9]|$)", re.IGNORECASE)
FORMATS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".jfif": "JPEG",
           ".gif": "GIF", ".webp": "WEBP", ".bmp": "BMP", ".tif": "TIFF",
           ".tiff": "TIFF", ".avif": "AVIF", ".ico": "ICO"}


def reference_key(value: str) -> str:
    return " ".join(value.split()).casefold()


def destination(value: str) -> str:
    value = value.strip()
    if value.startswith("<"):
        end = value.find(">")
        value = value[1:end] if end >= 0 else value
    else:
        # Standard single-line destinations; an optional quoted title is ignored.
        value = re.split(r"\s+[\"'(]", value, maxsplit=1)[0].strip()
    return re.sub(r"\\([\\()\[\] ])", r"\1", value)


def closing(text: str, start: int, left: str, right: str) -> int | None:
    depth = 0
    for index in range(start, len(text)):
        if index > 0 and text[index - 1] == "\\":
            continue
        if text[index] == left:
            depth += 1
        elif text[index] == right:
            depth -= 1
            if depth == 0:
                return index
    return None


def inline(text: str, references: dict[str, str]) -> tuple[str, list[dict]]:
    visible, usages = [], []
    index = 0
    while index < len(text):
        is_image = text.startswith("![", index)
        opening = index + 1 if is_image else index
        if text[opening:opening + 1] == "[" and (index == 0 or text[index - 1] != "\\"):
            end = closing(text, opening, "[", "]")
            if end is not None:
                label = text[opening + 1:end]
                next_index, target, matched = end + 1, None, False
                if text[next_index:next_index + 1] == "(":
                    finish = closing(text, next_index, "(", ")")
                    if finish is not None:
                        target = destination(text[next_index + 1:finish])
                        next_index, matched = finish + 1, True
                elif text[next_index:next_index + 1] == "[":
                    finish = closing(text, next_index, "[", "]")
                    if finish is not None:
                        key = text[next_index + 1:finish] or label
                        target = references.get(reference_key(key))
                        next_index, matched = finish + 1, True
                elif reference_key(label) in references or is_image:
                    target = references.get(reference_key(label))
                    matched = True
                if matched:
                    usages.append({"type": "image" if is_image else "link", "label": label, "target": target})
                    if not is_image:
                        inner_text, inner_usages = inline(label, references)
                        visible.append(inner_text)
                        usages.extend(inner_usages)
                    index = next_index
                    continue
        if text[index] == "<":
            finish = text.find(">", index + 1)
            if finish >= 0:
                value = text[index + 1:finish]
                if value.lower().startswith(("http://", "https://")):
                    usages.append({"type": "link", "label": "", "target": value})
                    index = finish + 1
                    continue
                if re.match(r"/?[a-zA-Z][^>]*$", value):
                    index = finish + 1
                    continue
        match = BARE_URL.match(text, index)
        if match:
            value = match.group().rstrip(".,;:!?。，；：！？）)")
            usages.append({"type": "link", "label": "", "target": value})
            index = match.end()
            continue
        visible.append(text[index])
        index += 1
    return "".join(visible), usages


def strip_code(markdown: str) -> str:
    lines, fence, frontmatter = [], None, False
    for index, line in enumerate(markdown.splitlines()):
        if index == 0 and line.strip() == "---":
            frontmatter = True
            lines.append("")
            continue
        if frontmatter:
            if line.strip() in ("---", "..."):
                frontmatter = False
            lines.append("")
            continue
        match = re.match(r"^\s{0,3}(`{3,}|~{3,})(.*)$", line)
        if fence is not None:
            if match and match[1][0] == fence[0] and len(match[1]) >= len(fence) and not match[2].strip():
                fence = None
            lines.append("")
        elif match:
            fence = match[1]
            lines.append("")
        elif line.startswith(("    ", "\t")):
            lines.append("")
        else:
            lines.append(line)
    text = "\n".join(lines)
    text = re.sub(r"<!--.*?-->", lambda m: "\n" * m[0].count("\n"), text, flags=re.DOTALL)
    return re.sub(r"(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)", "", text, flags=re.DOTALL)


def parse(markdown: str) -> tuple[list[str], list[dict], list[dict], list[dict]]:
    lines = strip_code(markdown).splitlines()
    references = {reference_key(match[1]): destination(match[2]) for line in lines if (match := REFERENCE.match(line))}
    texts, sections, usages, unsupported = [], [], [], []
    previous_image = False
    skip_line = False
    for number, line in enumerate(lines, 1):
        if skip_line:
            skip_line = False
            continue
        stripped = line.strip().lstrip("> ").strip()
        if REFERENCE.match(line):
            continue
        heading = ATX.match(line)
        setext = (number < len(lines) and stripped and re.fullmatch(r"\s{0,3}(?:=+|-+)\s*", lines[number]) is not None)
        if heading or setext:
            level = len(heading[1]) if heading else (1 if lines[number].strip().startswith("=") else 2)
            title = heading[2].rstrip("# ") if heading else stripped
            _, found = inline(title, references)
            usages.extend(dict(item, line=number) for item in found)
            if level == 2:
                sections.append({"title": title, "line": number, "chinese_characters": 0})
            if setext:
                skip_line = True
            previous_image = False
            continue
        if re.search(r"!\[\[|<img\b|<picture\b|<video\b", line, flags=re.IGNORECASE):
            unsupported.append({"kind": "unsupported_media", "line": number,
                                "message": "正文素材须用标准Markdown本地相对图片链接；HTML/Obsidian媒体不支持。"})
        # Blank lines between an image and its standalone caption are allowed.
        italic_caption = previous_image and re.fullmatch(r"(?:\*[^*].*\*|_[^_].*_)", stripped)
        if CAPTION.match(stripped.strip("*_")) or italic_caption:
            _, found = inline(line, references)
            usages.extend(dict(item, line=number) for item in found)
            previous_image = False
            continue
        visible, found = inline(line, references)
        usages.extend(dict(item, line=number) for item in found)
        texts.append(visible)
        if sections:
            sections[-1]["chinese_characters"] += len(CJK.findall(visible))
        if stripped:
            previous_image = any(item["type"] == "image" for item in found) and not visible.strip("* _")
    return texts, sections, usages, unsupported


def check_target(target: str | None, base: Path, image: bool) -> tuple[Path | None, str, str | None]:
    if target is None:
        return None, "unresolved", "引用式链接未找到定义。"
    if not target:
        return None, "invalid", "链接目标为空。"
    try:
        parsed = urlsplit(target)
        if parsed.scheme.lower() in ("http", "https"):
            if not parsed.hostname or any(char.isspace() for char in target) or re.search(r"%(?![0-9a-fA-F]{2})", target):
                return None, "external_syntax", "HTTP(S) URL语法无效。"
            _ = parsed.port
            if image:
                return None, "external_syntax", "正文图片须下载到本地并使用相对路径，远程图片不计入素材。"
            return None, "external_syntax_only", None
        if target.startswith("#"):
            return (None, "anchor", "图片目标不能是页内锚点。") if image else (None, "anchor_not_checked", None)
        if parsed.scheme or parsed.netloc:
            return None, "unsupported_scheme", "仅支持HTTP(S)、页内锚点和本地相对文件链接。"
        local = unquote(parsed.path)
        if not local or "\x00" in local:
            return None, "invalid", "本地文件路径无效。"
        path = Path(local)
        if path.is_absolute() or PureWindowsPath(local).is_absolute():
            if image:
                return None, "absolute", "图片必须使用相对于文章的本地路径。"
        resolved = (base / path).resolve()
        if not resolved.is_file():
            return resolved, "local", "本地链接文件不存在。"
        return resolved, "local", None
    except (ValueError, OSError) as exc:
        return None, "invalid", f"链接解析失败：{exc}"


def check_article(article: Path, min_chars: int | None = None, max_chars: int | None = None, min_body_images: int | None = None) -> dict:
    report = {"article": str(article.resolve()), "thresholds": {"min_chars": min_chars, "max_chars": max_chars,
              "min_body_images": min_body_images}, "chinese_characters": 0, "h2_sections": 0,
              "section_characters": [], "body_images_distinct": 0, "images": [], "links": [],
              "errors": [], "warnings": [], "passed": False,
              "manual_review_required": ["内容展开与事实来源", "关注钩子及结尾邀请", "素材真实性、许可与信息作用", "手机阅读效果"],
              "online_access_checked": False}
    try:
        markdown = article.read_text(encoding="utf-8-sig")
        texts, sections, usages, unsupported = parse(markdown)
    except (OSError, UnicodeError) as exc:
        report["errors"].append({"kind": "article_read_error", "message": str(exc)})
        return report
    report["chinese_characters"] = len(CJK.findall("\n".join(texts)))
    report["h2_sections"] = len(sections)
    report["section_characters"] = sections
    report["errors"].extend(unsupported)
    decoded: dict[Path, dict] = {}
    for item in usages:
        is_image = item["type"] == "image"
        path, validation, error = check_target(item["target"], article.parent, is_image)
        record = {"line": item["line"], "label": item["label"], "target": item["target"], "validation": validation}
        if path is not None:
            record["resolved_path"] = str(path)
        if is_image:
            filename = path.name if path is not None else Path(str(item["target"])).name
            record["is_cover"] = "封面" in item["label"] or COVER_FILENAME.search(filename) is not None
            record["valid"] = False
            if not error and path is not None:
                if path not in decoded:
                    try:
                        from PIL import Image
                        with Image.open(path) as picture:
                            actual_format, dimensions = picture.format, list(picture.size)
                            picture.verify()
                        with Image.open(path) as picture:
                            picture.load()
                        if FORMATS.get(path.suffix.casefold()) != actual_format:
                            raise ValueError(f"扩展名{path.suffix}与实际格式{actual_format}不匹配。")
                        decoded[path] = {"format": actual_format, "dimensions": dimensions,
                                         "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
                    except ImportError as exc:
                        decoded[path] = {"decode_error": str(exc)}
                    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
                        decoded[path] = {"decode_error": str(exc)}
                record.update(decoded[path])
                error = record.get("decode_error")
                record["valid"] = error is None
            report["images"].append(record)
        else:
            report["links"].append(record)
        if error:
            record["error"] = error
            report["errors"].append({"kind": "image_error" if is_image else "link_error", "line": item["line"],
                                     "target": item["target"], "message": error})
    cover_hashes = {item["sha256"] for item in report["images"] if item["valid"] and item["is_cover"]}
    body_hashes: set[str] = set()
    for item in report["images"]:
        digest = item.get("sha256")
        item["counts_as_body"] = bool(item["valid"] and not item["is_cover"] and digest not in cover_hashes and digest not in body_hashes)
        if item["counts_as_body"]:
            body_hashes.add(digest)
        elif item["valid"] and not item["is_cover"]:
            item["excluded_reason"] = "same_content_as_cover" if digest in cover_hashes else "duplicate_content"
    report["body_images_distinct"] = len(body_hashes)
    if min_chars is not None and report["chinese_characters"] < min_chars:
        report["errors"].append({"kind": "length", "message": f"净正文汉字数{report['chinese_characters']}低于明确指定的{min_chars}。"})
    if max_chars is not None and report["chinese_characters"] > max_chars:
        report["errors"].append({"kind": "length", "message": f"净正文汉字数{report['chinese_characters']}超过明确指定的{max_chars}。"})
    if min_body_images is not None and len(body_hashes) < min_body_images:
        report["errors"].append({"kind": "body_images", "message": f"不同有效正文图{len(body_hashes)}张，至少需要{min_body_images}张。"})
    if not any(text.strip() for text in texts):
        report["errors"].append({"kind": "empty_body", "message": "正文为空；标题和图片不能代替文章。"})
    report["passed"] = not report["errors"]
    return report


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--article", type=Path, required=True, help="Markdown文章绝对路径")
    parser.add_argument("--min-chars", type=int, help="仅在用户明确指定时设置净正文汉字下限")
    parser.add_argument("--max-chars", type=int, help="仅在用户明确指定时设置净正文汉字上限")
    parser.add_argument("--min-body-images", type=int, help="仅在用户明确指定时设置不同正文图下限")
    args = parser.parse_args()
    if not args.article.is_absolute():
        parser.error("--article必须是绝对路径")
    if (any(value is not None and value < 0 for value in (args.min_chars, args.max_chars, args.min_body_images))
            or (args.max_chars is not None and args.min_chars is not None and args.max_chars < args.min_chars)):
        parser.error("阈值必须非负，且--max-chars不得小于--min-chars")
    report = check_article(args.article, args.min_chars, args.max_chars, args.min_body_images)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
