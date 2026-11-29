import base64
from pathlib import Path
import tempfile
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
import documents

class DocumentTests(unittest.TestCase):
    def test_chunked_download_resume_and_changed_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "报告 space.md"
            content = bytes(range(256)) * 2049
            path.write_bytes(content)
            info = documents.dispatch(dict(op='file_stat', path=str(path)))
            self.assertEqual(info['size'], len(content))
            received = b''
            while len(received) < len(content):
                chunk = documents.dispatch(dict(op='file_chunk', path=str(path), version=info['version'], offset=str(len(received))))
                data = base64.b64decode(chunk['base64'])
                self.assertLessEqual(len(data), documents.CHUNK)
                received += data
            self.assertEqual(received, content)
            path.write_bytes(b'updated')
            with self.assertRaisesRegex(ValueError, '更新'):
                documents.dispatch(dict(op='file_chunk', path=str(path), version=info['version'], offset='0'))

    def test_reject_special_files_paths_offsets_and_allow_large_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'file.bin'
            path.write_bytes(b'abc')
            info = documents.dispatch(dict(op='file_stat', path=str(path)))
            for offset in ['-1', '4', 'no']:
                with self.assertRaises(ValueError):
                    documents.dispatch(dict(op='file_chunk', path=str(path), version=info['version'], offset=offset))
            for value in [str(Path(tmp)), '/dev/null', 'relative.md', '/bad\0name', '/' + 'a'*5000]:
                with self.assertRaises((ValueError, OSError)):
                    documents.dispatch(dict(op='file_stat', path=value))
            with path.open('wb') as file: file.truncate(2 * 1024**3)
            self.assertEqual(documents.dispatch(dict(op='file_stat', path=str(path)))['size'], 2 * 1024**3)

    def test_empty_and_relative_symlink_are_regular_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'empty.pdf'; path.touch()
            link = Path(tmp) / 'link.pdf'; link.symlink_to(path.name)
            self.assertEqual(documents.dispatch(dict(op='file_stat', path=str(link)))['size'], 0)

if __name__ == '__main__': unittest.main()
