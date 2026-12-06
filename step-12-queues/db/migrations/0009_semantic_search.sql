-- 0009: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Policy documents are split into passages, one rule each. Every passage
-- keeps its document and line, so an answer can cite exactly where it came
-- from, and an embedding: 1,024 numbers from the bge-m3 model on Workers AI
-- (@cf/baai/bge-m3). The column type must match the model: vector(1024).
-- Questions are embedded with the SAME model, so the two are comparable;
-- a vector from another model lives in a different space and its distances
-- mean nothing.
--
-- Nothing new about tenancy: org_id is in every key, and the same forced
-- row-level security as every other business table (0007) shows and accepts
-- only the current company's passages. Search by meaning adds no new way to
-- see another company's documents. The migration runs in every tenant
-- database (npm run db:migrate:all), shared and dedicated alike.

-- pgvector: the vector type and the distance operators (<=> is cosine distance).
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text        NOT NULL,
  -- A short name the citation uses, e.g. "discounts" or "returns".
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  -- add_policy_document replaces a document; the version says how often.
  version     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text,
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id      text         NOT NULL,
  document_id text         NOT NULL,
  -- Line N of the document is rule N: the citation a person checks.
  line        integer      NOT NULL CHECK (line BETWEEN 1 AND 1000),
  content     text         NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- org_id in the foreign key too: a passage can only belong to its own
  -- company's document. Replacing a document deletes its old passages.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products by meaning: one plain sentence per product, and its embedding
-- (filled in by npm run embed, per company).
ALTER TABLE products
  ADD COLUMN description text CHECK (description IS NULL OR length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding vector(1024);

-- The sample catalog's descriptions, by product name, for every company that
-- has these products (the owner runs this migration and bypasses RLS).
UPDATE products p
SET description = d.description
FROM (VALUES
  ('Banaspati Ghee 1kg', 'Hydrogenated vegetable ghee in a 1 kg tin, for frying and traditional cooking.'),
  ('Basmati Rice 5kg', 'Long-grain aged basmati rice in a 5 kg bag, for biryani and pulao.'),
  ('Black Tea 950g', 'Strong loose black tea in a 950 g family pack, for doodh patti and everyday chai.'),
  ('Chakki Atta 10kg', 'Stone-ground whole wheat flour in a 10 kg bag, for roti and chapati.'),
  ('Cooking Oil 1L', 'Refined vegetable cooking oil in a 1 litre bottle, for everyday frying.'),
  ('Daal Masoor 1kg', 'Split red lentils in a 1 kg pack, quick to cook for daal.'),
  ('Dish Soap 500ml', 'Lemon dishwashing liquid in a 500 ml bottle that cuts grease on pots and plates.'),
  ('Laundry Powder 1kg', 'Washing powder for clothes in a 1 kg box, for machine and hand wash.'),
  ('Mango Juice 1L', 'Sweet mango fruit drink in a 1 litre carton, best served chilled.'),
  ('Mineral Water 1.5L (6 pack)', 'Six 1.5 litre bottles of purified drinking water.'),
  ('Olive Oil 500ml', 'Extra virgin olive oil in a 500 ml glass bottle, for salads and light cooking.'),
  ('Salted Crisps 70g (12 pack)', 'Twelve 70 g bags of salted potato chips, a snack for shops and lunch boxes.'),
  ('Sella Rice 10kg', 'Parboiled sella rice in a 10 kg sack, grains stay separate, for restaurants and caterers.'),
  ('Tea Rusk 200g', 'Crunchy baked rusk biscuits in a 200 g pack, for dipping in tea.'),
  ('Green Tea 25 bags', 'Twenty-five green tea bags, a light caffeine drink often taken after meals.'),
  ('Jasmine Rice 5kg', 'Fragrant soft jasmine rice in a 5 kg bag, for Thai and Chinese dishes.'),
  ('Steel Bolts M10 (box of 100)', 'A box of 100 zinc-plated M10 steel hex bolts for machinery and steel frames.'),
  ('Hydraulic Oil 20L', 'A 20 litre drum of ISO 46 hydraulic oil for presses, lifts and forklifts.'),
  ('Corrugated Cartons (50)', 'Fifty flat-packed corrugated cardboard boxes for packing and shipping goods.'),
  ('Stretch Film Roll', 'A clear plastic stretch wrap roll for securing loads on pallets.'),
  ('Safety Helmet', 'A hard hat that protects workers'' heads on construction sites and factory floors.'),
  ('Hi-Vis Vest', 'A fluorescent high-visibility vest with reflective strips, so workers are seen near vehicles.')
) AS d(name, description)
WHERE p.name = d.name;

-- The same forced row-level security as 0007, on both new tables.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;

-- What the tools need: search reads both tables; add_policy_document
-- upserts a document and replaces its passages (DELETE then INSERT).
-- products already has SELECT (0006), which covers the new columns; only
-- npm run embed, as the owner, writes description_embedding.
GRANT SELECT, INSERT, UPDATE ON policy_documents TO stockroom_app;
GRANT SELECT, INSERT, DELETE ON policy_passages TO stockroom_app;
