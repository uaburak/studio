-- The profile grid's manual order (Instagram-like grid planner): null = never ordered, the post is
-- placed by its day / creation time as before (`compareGridOrder`, packages/contract grid-order.ts).
ALTER TABLE `contents` ADD `grid_position` integer;
