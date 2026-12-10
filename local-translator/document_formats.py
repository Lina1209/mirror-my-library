from __future__ import annotations
import zipfile
from pathlib import Path
from lxml import etree

def _xml_entries(ext, names):
    if ext == ".docx":
        return [n for n in names if n.startswith("word/") and n.endswith(".xml")]
    if ext == ".epub":
        return [n for n in names if n.lower().endswith((".xhtml", ".html", ".htm", ".ncx", ".opf"))]
    if ext in {".fb2", ".fb2.zip"}:
        return [n for n in names if n.lower().endswith(".fb2")]
    return []

def _root(data):
    return etree.fromstring(data, etree.XMLParser(remove_blank_text=False, resolve_entities=False, no_network=True))

def _collect(root, prefix, out):
    for i, node in enumerate(root.iter()):
        if not isinstance(node.tag, str):
            continue
        tag = node.tag.lower().split("}")[-1]
        if tag in {"script", "style"}:
            continue
        if node.text and node.text.strip():
            out.append({"locator": f"{prefix}|{i}|text", "text": node.text})
        if node.tail and node.tail.strip():
            out.append({"locator": f"{prefix}|{i}|tail", "text": node.tail})

def extract_package_segments(path, ext):
    path = Path(path); out = []
    if ext == ".fb2":
        _collect(_root(path.read_bytes()), "", out)
        return out
    with zipfile.ZipFile(path) as zf:
        entries = _xml_entries(ext, zf.namelist())
        if not entries:
            raise ValueError("В архиве не найдены поддерживаемые XML/XHTML части.")
        for name in entries:
            _collect(_root(zf.read(name)), name, out)
    if not out:
        raise ValueError("В документе не найден текст для перевода.")
    return out

def _replace(root, locator, value):
    try:
        _, index, kind = locator.rsplit("|", 2)
        setattr(list(root.iter())[int(index)], kind, value)
    except (ValueError, IndexError, AttributeError):
        raise ValueError(f"Не удалось восстановить фрагмент документа: {locator}")

def render_package(source, output, ext, translated):
    source=Path(source); output=Path(output)
    if ext == ".fb2":
        root=_root(source.read_bytes())
        for key,value in translated.items(): _replace(root,key,value)
        output.write_bytes(etree.tostring(root,encoding="UTF-8",xml_declaration=True))
        return
    with zipfile.ZipFile(source) as zin, zipfile.ZipFile(output,"w") as zout:
        entries=set(_xml_entries(ext,zin.namelist()))
        for info in zin.infolist():
            data=zin.read(info.filename)
            if info.filename in entries:
                root=_root(data)
                prefix=info.filename+"|"
                for key,value in translated.items():
                    if key.startswith(prefix): _replace(root,key,value)
                data=etree.tostring(root,encoding="UTF-8",xml_declaration=True)
            zout.writestr(info,data)

def package_output_extension(filename):
    low=filename.lower()
    return ".fb2.zip" if low.endswith(".fb2.zip") else Path(filename).suffix.lower()


def split_preserving_segment(value, limit=650):
    """Split one XML text node without losing outer or inter-chunk whitespace."""
    if limit < 100:
        raise ValueError("Chunk limit must be at least 100.")
    leading = value[:len(value) - len(value.lstrip())]
    trailing = value[len(value.rstrip()):]
    core = value.strip()
    if not core:
        return []
    import re
    words = list(re.finditer(r"\S+", core))
    result = []
    group_start = words[0].start()
    group_end = words[0].end()
    join_before = ""
    for word in words[1:]:
        candidate_end = word.end()
        if len(core[group_start:candidate_end]) <= limit:
            group_end = candidate_end
            continue
        result.append({
            "text": core[group_start:group_end],
            "join_before": join_before,
            "prefix": leading if not result else "",
            "suffix": "",
        })
        join_before = core[group_end:word.start()]
        group_start = word.start()
        group_end = word.end()
    result.append({
        "text": core[group_start:group_end],
        "join_before": join_before,
        "prefix": leading if not result else "",
        "suffix": trailing,
    })
    return result
