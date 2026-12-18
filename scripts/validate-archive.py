"""Reject ambiguous archive members before extracting release bytes."""
import posixpath
import sys
import tarfile

seen = set()
try:
    with tarfile.open(sys.argv[1], 'r:gz') as archive:
        for member in archive:
            parts = member.name.split('/')
            name = posixpath.normpath(member.name)
            if member.name.startswith('/') or '..' in parts or name in seen or not (member.isfile() or member.isdir()):
                raise ValueError('Unsafe archive')
            seen.add(name)
except (OSError, tarfile.TarError, ValueError, IndexError):
    sys.exit('Invalid archive members')
