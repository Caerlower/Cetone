"""Builds Plutus V3 ScriptContexts as Plutus Data, in the shape the ledger gives scripts (and
Aiken's stdlib mirrors), for tests and for computing what a wallet signs."""
from pdata import Constr, Map

NONE = Constr(1, [])
def some(x): return Constr(0, [x])
def vk_cred(h): return Constr(0, [h])
def script_cred(h): return Constr(1, [h])
def address(payment, stake=None):
    """stake: a credential for an inline stake credential, or None."""
    return Constr(0, [payment, some(Constr(0, [stake])) if stake is not None else NONE])
def lovelace(n): return Map([(b"", Map([(b"", n)]))])
NO_DATUM = Constr(0, [])
def inline_datum(d): return Constr(2, [d])
def output(addr, value, datum=NO_DATUM, ref_script=NONE): return Constr(0, [addr, value, datum, ref_script])
def out_ref(txid, index): return Constr(0, [txid, index])
def tx_in(ref, out): return Constr(0, [ref, out])
def spend_purpose(ref): return Constr(1, [ref])
EVERYTHING = Constr(0, [Constr(0, [Constr(0, []), Constr(1, [])]), Constr(0, [Constr(2, []), Constr(1, [])])])

def tx_info(inputs, outputs, fee, redeemers, txid, reference_inputs=()):
    return Constr(0, [list(inputs), list(reference_inputs), list(outputs), fee, Map([]), [], Map([]),
                      EVERYTHING, [], Map(list(redeemers)), Map([]), txid, Map([]), [], NONE, NONE])

def spending_context(info, redeemer, own_ref, datum=None):
    return Constr(0, [info, redeemer, Constr(1, [own_ref, some(datum) if datum is not None else NONE])])
