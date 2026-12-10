from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from document_formats import extract_package_segments, render_package, split_preserving_segment


class PackageFormatTests(unittest.TestCase):
    def test_docx_keeps_images_and_replaces_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "sample.docx"
            output = Path(tmp) / "translated.docx"
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr(
                    "word/document.xml",
                    b'<?xml version="1.0"?><w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>Hello.</w:t></w:r></w:p></w:body></w:document>',
                )
                archive.writestr("word/media/image1.png", b"IMAGE_BYTES")
            segments = extract_package_segments(source, ".docx")
            self.assertEqual(len(segments), 1)
            render_package(source, output, ".docx", {segments[0]["locator"]: "Привет."})
            with zipfile.ZipFile(source) as original, zipfile.ZipFile(output) as translated:
                self.assertEqual(original.namelist(), translated.namelist())
                self.assertEqual(translated.read("word/media/image1.png"), b"IMAGE_BYTES")
                self.assertIn("Привет.", translated.read("word/document.xml").decode("utf-8"))

    def test_epub_keeps_mimetype_order_and_cover(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "sample.epub"
            output = Path(tmp) / "translated.epub"
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
                archive.writestr(
                    "OEBPS/chapter.xhtml",
                    b'<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello reader.</p></body></html>',
                )
                archive.writestr("OEBPS/images/cover.jpg", b"COVER_BYTES")
            segments = extract_package_segments(source, ".epub")
            render_package(source, output, ".epub", {segments[0]["locator"]: "Привет, читатель."})
            with zipfile.ZipFile(output) as archive:
                entries = archive.infolist()
                self.assertEqual(entries[0].filename, "mimetype")
                self.assertEqual(entries[0].compress_type, zipfile.ZIP_STORED)
                self.assertEqual(archive.read("OEBPS/images/cover.jpg"), b"COVER_BYTES")
                self.assertIn("Привет, читатель.", archive.read("OEBPS/chapter.xhtml").decode("utf-8"))

    def test_split_preserves_whitespace_between_translated_parts(self):
        source = "  " + ("First sentence with several words.  " * 5) + "Last sentence.  "
        parts = split_preserving_segment(source, limit=100)
        self.assertGreater(len(parts), 1)
        self.assertEqual(parts[0]["prefix"], "  ")
        self.assertEqual(parts[-1]["suffix"], "  ")
        rebuilt = parts[0]["prefix"] + parts[0]["text"] + "".join(
            part["join_before"] + part["text"] for part in parts[1:]
        ) + parts[-1]["suffix"]
        self.assertEqual(rebuilt, source)

    def test_fb2_replaces_xml_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "sample.fb2"
            output = Path(tmp) / "translated.fb2"
            source.write_text(
                '<?xml version="1.0" encoding="utf-8"?><FictionBook><body><section><p>Hello.</p></section></body></FictionBook>',
                encoding="utf-8",
            )
            segments = extract_package_segments(source, ".fb2")
            render_package(source, output, ".fb2", {segments[0]["locator"]: "Здравствуйте."})
            self.assertIn("Здравствуйте.", output.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
