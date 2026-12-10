import React, { useState, useEffect, useCallback, useMemo } from 'react';
import type { Category, MenuItem } from '../data/menu';
import { MenuItemCard } from './MenuItemCard';
import { dishService } from '../services/dishService';
import { useLanguage } from '../context/LanguageContext';
import { matchesDishSearchQuery } from '../utils/foodLocalization';

interface MenuSectionProps {
  category: Category;
  searchQuery?: string;
}

export const MenuSection: React.FC<MenuSectionProps> = ({ category, searchQuery = '' }) => {
  const getCategoryDishes = useCallback(
    () =>
      dishService.getActiveDishes(category.id).map((d) => ({
        id: d.id,
        name: d.name,
        nameTa: d.nameTa,
        categoryId: d.categoryId,
        image: d.image,
      })),
    [category.id]
  );

  const [dishes, setDishes] = useState<Array<MenuItem & { nameTa?: string }>>(getCategoryDishes);
  const { categoryName } = useLanguage();

  useEffect(() => {
    const handleDishesUpdated = () => setDishes(getCategoryDishes());
    window.addEventListener('kanchi:dishes-updated', handleDishesUpdated);
    return () => window.removeEventListener('kanchi:dishes-updated', handleDishesUpdated);
  }, [getCategoryDishes]);

  const filteredDishes = useMemo(() => {
    if (!searchQuery.trim()) return dishes;
    return dishes.filter((item) => matchesDishSearchQuery(item, searchQuery));
  }, [dishes, searchQuery]);

  if (filteredDishes.length === 0) {
    return null;
  }

  const localizedCategoryName = categoryName(category.id, category.name);

  return (
    <section
      id={`category-${category.id}`}
      aria-labelledby={`heading-category-${category.id}`}
      className="py-6 sm:py-8 scroll-mt-28 sm:scroll-mt-32"
    >
      <div className="flex items-center justify-between mb-4 sm:mb-6">
        <h3
          id={`heading-category-${category.id}`}
          className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight"
        >
          {localizedCategoryName}
        </h3>
        <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-orange-50 text-primary border border-orange-200">
          {filteredDishes.length}
        </span>
      </div>

      {/* Responsive Grid: 1 col on <340px, 2 cols on mobile (340px-639px), 3 cols on tablet, 4 cols on desktop */}
      <div className="grid grid-cols-1 min-[340px]:grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-5">
        {filteredDishes.map((item) => (
          <MenuItemCard key={item.id} item={item} categoryLabel={localizedCategoryName} />
        ))}
      </div>
    </section>
  );
};
