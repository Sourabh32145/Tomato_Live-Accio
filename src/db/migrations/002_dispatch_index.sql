-- Dispatch looks for READY orders with no rider: the surge count and the reconciler both do this.
-- A partial index keeps that lookup small however many finished orders pile up.
CREATE INDEX IF NOT EXISTS orders_unassigned_ready
  ON orders (updated_at)
  WHERE status = 'READY' AND rider_id IS NULL;
