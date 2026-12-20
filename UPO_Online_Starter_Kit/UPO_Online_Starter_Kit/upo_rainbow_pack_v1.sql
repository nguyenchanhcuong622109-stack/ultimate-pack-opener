-- UPO Rainbow Pack V1
-- Adds the fixed Rainbow bundle and extends six-pack allowlists without changing
-- legacy pack prices, rarity settings, wallets, or reward balances.

BEGIN;

-- Preserve each environment's original baseline when Rainbow is first added.
UPDATE public.upo_economy_settings
SET revision = revision + 1,
    updated_at = now(),
    pack_prices = CASE
      WHEN coalesce(pack_prices, '{}'::jsonb) ? 'rainbow' THEN pack_prices
      ELSE jsonb_set(coalesce(pack_prices, '{}'::jsonb), '{rainbow}', '500'::jsonb, true)
    END;

ALTER TABLE public.upo_custom_cards
  DROP CONSTRAINT IF EXISTS upo_custom_cards_pack_key_v1_check,
  DROP CONSTRAINT IF EXISTS upo_custom_cards_pack_keys_check;

ALTER TABLE public.upo_custom_cards
  ADD CONSTRAINT upo_custom_cards_pack_key_v1_check
    CHECK (pack_key = ANY (ARRAY['pokemon','football','meme','basketball','anime_heroes','supercar','rainbow']::text[])),
  ADD CONSTRAINT upo_custom_cards_pack_keys_check
    CHECK (pack_keys <@ ARRAY['pokemon','football','meme','basketball','anime_heroes','supercar','rainbow']::text[]);

ALTER TABLE public.upo_online_pack_transactions
  DROP CONSTRAINT IF EXISTS upo_online_pack_transactions_pack_key_check;

ALTER TABLE public.upo_online_pack_transactions
  ADD CONSTRAINT upo_online_pack_transactions_pack_key_check
    CHECK (pack_key = ANY (ARRAY['pokemon','football','meme','basketball','anime_heroes','supercar','rainbow']::text[]));

-- Extend the existing database validation lists in-place. CREATE OR REPLACE
-- retains each function's body, owner, SECURITY mode, search_path and grants;
-- only the exact six-pack allowlist receives the seventh value.
DO $rainbow_pack_functions$
DECLARE
  v_row record;
  v_definition text;
  v_updated integer := 0;
BEGIN
  FOR v_row IN
    SELECT p.oid, pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind = 'f'
      AND pg_get_functiondef(p.oid) LIKE '%''pokemon'',''football'',''meme'',''basketball'',''anime_heroes'',''supercar''%'
  LOOP
    v_definition := replace(
      v_row.definition,
      $find$'pokemon','football','meme','basketball','anime_heroes','supercar'$find$,
      $replace$'pokemon','football','meme','basketball','anime_heroes','supercar','rainbow'$replace$
    );

    IF v_definition = v_row.definition THEN
      RAISE EXCEPTION 'Rainbow allowlist was not changed for function %', v_row.oid::regprocedure;
    END IF;

    EXECUTE v_definition;
    v_updated := v_updated + 1;
  END LOOP;

  IF v_updated <> 6 THEN
    RAISE EXCEPTION 'Expected to update 6 existing Rainbow pack validation functions; updated %', v_updated;
  END IF;
END;
$rainbow_pack_functions$;

COMMIT;
