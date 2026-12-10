import React, { useState } from 'react';
import { Plus, Pencil, Trash2, X, Check } from 'lucide-react';
import { useCart, type FoodQuantity } from '../context/CartContext';
import { useLanguage } from '../context/LanguageContext';
import {
  MEASUREMENT_UNITS,
  formatQuantityWithUnit,
  getDishUnitConfig,
  normalizeUnitId,
} from '../data/units';

export const FoodQuantitySelector: React.FC = () => {
  const { cartItems, foodQuantities, addFoodQuantity, updateFoodQuantity, removeFoodQuantity } =
    useCart();
  const { t, dishName, lang } = useLanguage();
  const isTa = lang === 'ta';

  const [activeInputId, setActiveInputId] = useState<string | null>(null);
  const [quantityInput, setQuantityInput] = useState('');
  const [unitInput, setUnitInput] = useState('Kilograms');
  const [error, setError] = useState('');

  if (cartItems.length === 0) return null;

  function validateQty(): number | null {
    setError('');
    const qty = parseFloat(quantityInput);
    if (isNaN(qty) || quantityInput.trim() === '') {
      setError(t.validationInvalidKg);
      return null;
    }
    if (qty <= 0) {
      setError(t.validationZeroKg);
      return null;
    }
    return Math.round(qty * 1000) / 1000;
  }

  function handleAdd(itemKey: string, name: string) {
    const valid = validateQty();
    if (valid === null) return;

    const fq: FoodQuantity = {
      dishId: itemKey,
      dishName: name,
      quantity: valid,
      unit: unitInput || 'Kilograms',
    };
    addFoodQuantity(fq);
    setActiveInputId(null);
    setQuantityInput('');
  }

  function handleSaveEdit(itemKey: string) {
    const valid = validateQty();
    if (valid === null) return;
    updateFoodQuantity(itemKey, valid, unitInput);
    setActiveInputId(null);
    setQuantityInput('');
  }

  function startEdit(fq: FoodQuantity) {
    setActiveInputId(fq.dishId);
    setQuantityInput(String(fq.quantity));
    setUnitInput(normalizeUnitId(fq.unit || 'Kilograms'));
    setError('');
  }

  function startAdd(itemKey: string, categoryId: string) {
    const cfg = getDishUnitConfig(categoryId);
    setActiveInputId(itemKey);
    setQuantityInput('');
    setUnitInput(normalizeUnitId(cfg.defaultUnit || 'Kilograms'));
    setError('');
  }

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold text-slate-900">{t.foodQuantityTitle}</h3>

      <div className="space-y-2">
        {cartItems.map((item) => {
          const itemKey = item.cartItemId || item.id;
          const fq =
            foodQuantities.find((q) => q.dishId === itemKey) ||
            foodQuantities.find((q) => q.dishId === item.id);
          const isEditing = activeInputId === itemKey;
          const displayNm = dishName(item.id, item.name);

          if (isEditing) {
            return (
              <div
                key={itemKey}
                className="border border-orange-300 rounded-xl p-3 bg-orange-50/60 space-y-2"
              >
                <p className="text-sm font-semibold text-slate-900">{displayNm}</p>
                <div className="flex flex-wrap gap-2 items-center">
                  <input
                    type="number"
                    min="0.001"
                    step="any"
                    value={quantityInput}
                    onChange={(e) => {
                      setQuantityInput(e.target.value);
                      setError('');
                    }}
                    className="w-24 px-2.5 py-1.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary bg-white"
                    placeholder={t.enterQuantityKg}
                    autoFocus
                  />
                  <select
                    value={unitInput}
                    onChange={(e) => setUnitInput(e.target.value)}
                    aria-label={t.unitLabel}
                    className="px-2 py-1.5 border border-slate-300 rounded-lg text-xs sm:text-sm bg-white text-slate-800 font-medium focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                  >
                    {MEASUREMENT_UNITS.map((u) => (
                      <option key={u.id} value={u.id}>
                        {isTa ? u.labelTa : u.labelEn}
                      </option>
                    ))}
                  </select>
                  <div className="flex gap-1 ml-auto">
                    <button
                      type="button"
                      onClick={() => (fq ? handleSaveEdit(fq.dishId) : handleAdd(itemKey, item.name))}
                      className="px-3 py-1.5 bg-primary hover:bg-[#c2410c] text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer flex items-center gap-1 shadow-2xs"
                    >
                      {fq ? <Check size={14} /> : t.addQuantity}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveInputId(null);
                        setQuantityInput('');
                        setError('');
                      }}
                      className="px-3 py-1.5 bg-slate-100 text-slate-600 rounded-lg text-xs font-semibold hover:bg-slate-200 transition-colors cursor-pointer"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
                {error && <p className="text-red-500 text-xs font-medium">{error}</p>}
              </div>
            );
          }

          if (fq) {
            return (
              <div
                key={itemKey}
                className="flex items-center justify-between gap-2 py-2 px-3 bg-orange-50/50 rounded-xl border border-orange-200/70"
              >
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-slate-900 truncate">{displayNm}</p>
                  <p className="text-xs text-primary font-bold">
                    {formatQuantityWithUnit(fq.quantity, fq.unit, isTa)}
                  </p>
                </div>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => startEdit(fq)}
                    aria-label={`Edit ${displayNm}`}
                    className="p-1.5 text-primary hover:text-[#c2410c] hover:bg-orange-100/70 rounded-lg transition-colors cursor-pointer"
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeFoodQuantity(fq.dishId)}
                    aria-label={`Remove ${displayNm}`}
                    className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          }

          return (
            <div
              key={itemKey}
              className="flex items-center justify-between gap-2 py-2 px-3 border border-dashed border-slate-200 rounded-xl hover:border-orange-300 transition-colors"
            >
              <p className="text-sm font-medium text-slate-800 truncate flex-1">{displayNm}</p>
              <button
                type="button"
                onClick={() => startAdd(itemKey, item.categoryId)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-primary hover:bg-orange-50 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Plus size={14} />
                {t.addFoodQuantity}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
};
