ALTER TABLE users ALTER COLUMN created TYPE DOUBLE PRECISION; ALTER TABLE shops ALTER COLUMN created TYPE DOUBLE PRECISION; ALTER TABLE bundles ALTER COLUMN created TYPE DOUBLE PRECISION; ALTER TABLE orders ALTER COLUMN created TYPE DOUBLE PRECISION; ALTER TABLE tokens ALTER COLUMN created TYPE DOUBLE PRECISION;

CREATE OR REPLACE FUNCTION grab_bundle(p_bid TEXT) RETURNS TABLE(ok BOOLEAN, err TEXT, stock INT) AS $$
DECLARE d JSONB; s INT; endat BIGINT;
BEGIN
  SELECT data::jsonb INTO d FROM bundles WHERE id = p_bid FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT FALSE, '套餐不存在'::TEXT, 0; RETURN; END IF;
  endat := (d->>'endAt')::BIGINT;
  IF endat <= (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT THEN RETURN QUERY SELECT FALSE, '本场已结束'::TEXT, 0; RETURN; END IF;
  s := (d->>'stock')::INT;
  IF s <= 0 THEN RETURN QUERY SELECT FALSE, '已抢光，手慢无！'::TEXT, 0; RETURN; END IF;
  s := s - 1;
  d := jsonb_set(d, '{stock}', to_jsonb(s));
  UPDATE bundles SET data = d::TEXT WHERE id = p_bid;
  RETURN QUERY SELECT TRUE, NULL::TEXT, s;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION change_product_stock(p_sid TEXT, p_pid TEXT, p_delta INT) RETURNS TABLE(ok BOOLEAN, err TEXT, stock INT) AS $$
DECLARE d JSONB; prods JSONB; prod JSONB; idx INT := -1; i INT; st INT;
BEGIN
  SELECT data::jsonb INTO d FROM shops WHERE id = p_sid FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT FALSE, '商品不存在'::TEXT, 0; RETURN; END IF;
  prods := d->'products';
  FOR i IN 0..jsonb_array_length(prods)-1 LOOP
    IF prods->i->>'id' = p_pid THEN idx := i; EXIT; END IF;
  END LOOP;
  IF idx < 0 THEN RETURN QUERY SELECT FALSE, '商品不存在'::TEXT, 0; RETURN; END IF;
  prod := prods->idx;
  st := 0;
  IF prod ? 'stock' AND prod->>'stock' IS NOT NULL THEN
    st := (prod->>'stock')::INT + p_delta;
    IF st < 0 THEN RETURN QUERY SELECT FALSE, '已抢光，手慢无！'::TEXT, 0; RETURN; END IF;
    prods := jsonb_set(prods, ARRAY[idx::TEXT], jsonb_set(prod, '{stock}', to_jsonb(st)));
  END IF;
  UPDATE shops SET data = jsonb_set(d, '{products}', prods)::TEXT WHERE id = p_sid;
  RETURN QUERY SELECT TRUE, NULL::TEXT, st;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reset_snack_data() RETURNS VOID AS $$
BEGIN
  DELETE FROM shops; DELETE FROM bundles; DELETE FROM orders;
  UPDATE users SET member_of = '{}';
END;
$$ LANGUAGE plpgsql;

GRANT EXECUTE ON FUNCTION grab_bundle(TEXT) TO service_role, authenticated, anon;
GRANT EXECUTE ON FUNCTION change_product_stock(TEXT,TEXT,INT) TO service_role, authenticated, anon;
GRANT EXECUTE ON FUNCTION reset_snack_data() TO service_role, authenticated, anon;
