-- 0003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends on the
-- WHOLE key, not on part of it.
-- Broken by staging.sales_1nf, whose key is (org_id, order_number, product):
--   - order_date, customer_name, customer_email and customer_city depend
--     only on order_number (part of the key), so they repeat on every line
--     of the same order;
--   - category and category_tax_rate depend only on product (the other
--     part), so they repeat on every sale of that product, and can disagree:
--     two rows file "Cooking Oil 1L" under "Grocery".
--   - quantity and unit_price depend on the whole key (this product in this
--     order), so they stay on the order line.
--
-- Fix: one table per part of the key. Where the 1NF rows disagree, we keep
-- the value most rows agree on (the mode) and say so in NOTES.md.

-- Facts about an order: depend on order_number alone.
CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_number   text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_number)
);

INSERT INTO staging.orders_2nf (org_id, order_number, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_number)
  org_id, order_number, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_number;

-- Facts about a product: depend on product alone.
CREATE TABLE staging.products_2nf (
  org_id            text          NOT NULL,
  product           text          NOT NULL,
  category          text          NOT NULL,
  category_tax_rate numeric(4, 3) NOT NULL,
  PRIMARY KEY (org_id, product)
);

INSERT INTO staging.products_2nf (org_id, product, category, category_tax_rate)
SELECT
  org_id,
  product,
  mode() WITHIN GROUP (ORDER BY category),
  mode() WITHIN GROUP (ORDER BY category_tax_rate)
FROM staging.sales_1nf
GROUP BY org_id, product;

-- Facts about one product in one order: depend on the whole key.
CREATE TABLE staging.order_lines_2nf (
  org_id       text           NOT NULL,
  order_number text           NOT NULL,
  product      text           NOT NULL,
  quantity     integer        NOT NULL CHECK (quantity > 0),
  unit_price   numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_number, product),
  FOREIGN KEY (org_id, order_number) REFERENCES staging.orders_2nf (org_id, order_number),
  FOREIGN KEY (org_id, product) REFERENCES staging.products_2nf (org_id, product)
);

INSERT INTO staging.order_lines_2nf (org_id, order_number, product, quantity, unit_price)
SELECT org_id, order_number, product, quantity, unit_price
FROM staging.sales_1nf;
