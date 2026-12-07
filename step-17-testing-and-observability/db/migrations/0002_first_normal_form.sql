-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups.
-- Broken by: product, category, category_tax_rate, unit_price and quantity
-- in staging.flat_sales, which sometimes hold a list ("A; B") for several
-- products bought in one order.
--
-- Fix: split each list into one row per product. The five lists line up by
-- position, so unnest() walks them side by side. Each cell now has one value,
-- so the text columns can become real numbers with checks.
--
-- Key: an order has each product at most once, so one row is identified by
-- (org_id, order_number, product).

CREATE TABLE staging.sales_1nf (
  org_id            text          NOT NULL,
  order_number      text          NOT NULL,
  product           text          NOT NULL,
  order_date        date          NOT NULL,
  customer_name     text          NOT NULL,
  customer_email    text          NOT NULL,
  customer_city     text          NOT NULL,
  category          text          NOT NULL,
  category_tax_rate numeric(4, 3) NOT NULL CHECK (category_tax_rate >= 0 AND category_tax_rate < 1),
  unit_price        numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity          integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_number, product)
);

INSERT INTO staging.sales_1nf
  (org_id, order_number, product, order_date, customer_name, customer_email, customer_city,
   category, category_tax_rate, unit_price, quantity)
SELECT
  f.org_id,
  f.order_number,
  trim(item.product),
  f.order_date,
  trim(f.customer_name),
  lower(trim(f.customer_email)),  -- emails compare case-insensitively
  trim(f.customer_city),
  trim(item.category),
  trim(item.tax_rate)::numeric,
  trim(item.unit_price)::numeric,
  trim(item.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.category_tax_rate, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS item(product, category, tax_rate, unit_price, quantity);
