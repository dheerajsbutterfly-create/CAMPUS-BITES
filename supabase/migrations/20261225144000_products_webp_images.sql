-- Step 5: Point product image_url records to optimized WebP assets
-- IMPORTANT: Review before applying to the live Supabase database.

BEGIN;

UPDATE public.products SET image_url = 'images/image_1.webp' WHERE slug = 'chocolate-donuts';
UPDATE public.products SET image_url = 'images/image_2.webp' WHERE slug = 'bamboloni';
UPDATE public.products SET image_url = 'images/image_3.webp' WHERE slug = 'sandwich';
UPDATE public.products SET image_url = 'images/image_4.webp' WHERE slug = 'lays-recipe';

COMMIT;
