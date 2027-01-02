-- Structural contract checks for repeatable V31 withdrawal settlement/reorg cycles.
-- This complements, but does not replace, transactional integration tests.
DO $$
DECLARE
  settle_fn text;
  reverse_fn text;
  reserve_index text;
BEGIN
  SELECT regexp_replace(pg_get_functiondef(
    'public.settle_native_network_withdrawal(uuid,integer,text,bigint)'::regprocedure),
    '[[:space:]]','','g') INTO settle_fn;
  SELECT regexp_replace(pg_get_functiondef(
    'public.reverse_native_network_withdrawal_settlement(uuid)'::regprocedure),
    '[[:space:]]','','g') INTO reverse_fn;

  IF position('IFe.settlement_journal_idISNOTNULLTHENRETAURNe.settlement_journal_id;' IN settle_fn)>0 THEN
    RAISE EXCEPTION 'settlement idempotency guard contains an unexpected token';
  END IF;
  IF position('IFe.settlement_journal_idISNOTNULLTHENRETRUNe.settlement_journal_id;' IN settle_fn)>0 THEN
    RAISE EXCEPTION 'settlement idempotency guard contains an unexpected token';
  END IF;
  IF position('IFe.settlement_journal_idISNOTNULLTHENRETURNe.settlement_journal_id;' IN settle_fn)=0 THEN
    RAISE EXCEPTION 'settlement must return the existing journal on duplicate confirmation';
  END IF;
  IF position('reversal_journal_id=NULL' IN settle_fn)=0 THEN
    RAISE EXCEPTION 'a fresh settlement must clear the prior reversal pointer';
  END IF;
  IF position('statusIN(''broadcast'',''signed'',''reserved'',''reorged'')' IN settle_fn)=0 THEN
    RAISE EXCEPTION 're-settlement must consume the reorged reserve reservations';
  END IF;

  IF position('FORUPDATE' IN reverse_fn)=0
     OR position('e.status<>''reorged''' IN reverse_fn)=0 THEN
    RAISE EXCEPTION 'reversal must lock the withdrawal and require reorged execution state';
  END IF;
  IF position('IFe.reversal_journal_idISNOTNULLTHENRETURNtrue;' IN reverse_fn)=0 THEN
    RAISE EXCEPTION 'reversal must be idempotent for an already reversed settlement';
  END IF;
  IF position('-amount_base_units' IN reverse_fn)=0
     OR position('status=''reversed''' IN reverse_fn)=0 THEN
    RAISE EXCEPTION 'reversal must post inverse ledger entries and mark prior journal reversed';
  END IF;
  IF position('settlement_journal_id=NULL' IN reverse_fn)=0
     OR position('reversal_journal_id=reversal_id' IN reverse_fn)=0 THEN
    RAISE EXCEPTION 'reversal must preserve its audit pointer and clear active settlement pointer';
  END IF;

  SELECT indexdef INTO reserve_index FROM pg_indexes
   WHERE schemaname='public' AND indexname='native_network_one_active_reservation_per_outpoint';
  IF reserve_index IS NULL OR position('reorged' IN reserve_index)=0 THEN
    RAISE EXCEPTION 'reorged outpoints must remain protected from duplicate reservation';
  END IF;
END;
$$;
