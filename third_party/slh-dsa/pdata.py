"""Plutus Data with the exact CBOR encoding of the serialiseData builtin, a decoder, and the
transaction intent that cardanobikes's wallets sign:
    blake2b_256(domain || serialiseData(input references) || serialiseData(outputs))."""
import hashlib

class Constr:
    def __init__(self, tag, fields): self.tag, self.fields = tag, list(fields)
    def __eq__(self, o): return isinstance(o, Constr) and (self.tag, self.fields) == (o.tag, o.fields)
    def __repr__(self): return f"Constr({self.tag}, {self.fields!r})"
class Map:
    def __init__(self, pairs): self.pairs = list(pairs)
    def __eq__(self, o): return isinstance(o, Map) and self.pairs == o.pairs
    def __repr__(self): return f"Map({self.pairs!r})"
# Lists are Python lists, integers are ints, byte strings are bytes.

def _head(major, n):
    if n < 24: return bytes([major << 5 | n])
    for ai, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
        if n < 1 << (8 * size): return bytes([major << 5 | ai]) + n.to_bytes(size, "big")
    raise ValueError("too large")

def _bytes(b):
    if len(b) <= 64: return _head(2, len(b)) + b
    return b"\x5f" + b"".join(_head(2, len(b[i:i + 64])) + b[i:i + 64] for i in range(0, len(b), 64)) + b"\xff"

def _list(xs):
    return b"\x80" if not xs else b"\x9f" + b"".join(encode(x) for x in xs) + b"\xff"

def encode(d):
    if isinstance(d, Constr):
        t = d.tag
        if 0 <= t < 7: return _head(6, 121 + t) + _list(d.fields)
        if 7 <= t < 128: return _head(6, 1280 + t - 7) + _list(d.fields)
        return _head(6, 102) + b"\x82" + encode(t) + _list(d.fields)
    if isinstance(d, Map):
        return _head(5, len(d.pairs)) + b"".join(encode(k) + encode(v) for k, v in d.pairs)
    if isinstance(d, list): return _list(d)
    if isinstance(d, bool): raise TypeError("bool is not Data")
    if isinstance(d, int):
        if 0 <= d < 1 << 64: return _head(0, d)
        if -(1 << 64) <= d < 0: return _head(1, -1 - d)
        m = d if d >= 0 else -1 - d
        return _head(6, 2 if d >= 0 else 3) + _bytes(m.to_bytes((m.bit_length() + 7) // 8, "big"))
    if isinstance(d, (bytes, bytearray)): return _bytes(bytes(d))
    raise TypeError(type(d))

def decode(b):
    d, i = _dec(b, 0)
    assert i == len(b), "trailing bytes"
    return d

def _arg(b, i):
    ai = b[i] & 31
    if ai < 24: return ai, i + 1
    size = {24: 1, 25: 2, 26: 4, 27: 8}.get(ai)
    if size is None: return None, i + 1          # indefinite
    return int.from_bytes(b[i + 1:i + 1 + size], "big"), i + 1 + size

def _dec(b, i):
    major = b[i] >> 5
    n, j = _arg(b, i)
    if major == 0: return n, j
    if major == 1: return -1 - n, j
    if major == 2:
        if n is not None: return bytes(b[j:j + n]), j + n
        out = b""
        while b[j] != 0xff:
            chunk, j = _dec(b, j); out += chunk
        return out, j + 1
    if major == 4:
        xs = []
        if n is None:
            while b[j] != 0xff:
                x, j = _dec(b, j); xs.append(x)
            return xs, j + 1
        for _ in range(n):
            x, j = _dec(b, j); xs.append(x)
        return xs, j
    if major == 5:
        pairs = []
        for _ in range(n):
            k, j = _dec(b, j); v, j = _dec(b, j); pairs.append((k, v))
        return Map(pairs), j
    if major == 6:
        inner, j = _dec(b, j)
        if 121 <= n < 128: return Constr(n - 121, inner), j
        if 1280 <= n < 1401: return Constr(n - 1280 + 7, inner), j
        if n == 102: return Constr(inner[0], inner[1]), j
        if n == 2: return int.from_bytes(inner, "big"), j
        if n == 3: return -1 - int.from_bytes(inner, "big"), j
    raise ValueError(f"unsupported CBOR at {i}")

def intent(domain, input_refs, outputs):
    """The message the wallets sign, from the ledger's view of a transaction."""
    return hashlib.blake2b(domain + encode(list(input_refs)) + encode(list(outputs)), digest_size=32).digest()

def intent_of_context(domain, ctx):
    """Same, read from a Plutus V3 ScriptContext."""
    info = ctx.fields[0]
    refs = [i.fields[0] for i in info.fields[0]]
    return intent(domain, refs, info.fields[2])
