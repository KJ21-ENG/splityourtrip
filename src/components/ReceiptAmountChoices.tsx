import React from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { formatCurrencyAmount } from '../services/currency';
import { amountInput, ReceiptAmountDraft, reviewAmount } from '../services/receiptAmountReview';
import { useResponsive } from '../theme/responsive';
import { useTheme } from '../theme/useThemeStore';

interface Props {
  draft: ReceiptAmountDraft;
  currency?: string | null;
  onChange: (value: string) => void;
}

export function ReceiptAmountChoices({ draft, currency, onChange }: Props) {
  const { colors } = useTheme();
  const { isSmall, scaleFont } = useResponsive();
  if (!draft.amountChoicesPaise) return null;
  const { amountPaise } = reviewAmount(draft);
  return (
    <View style={{ marginVertical: 12, gap: 6 }}>
      <Text style={{ color: colors.text, fontSize: scaleFont(15), fontWeight: '600' }}>
        Which amount is on the receipt?
      </Text>
      <Text style={{ color: colors.textSecondary, fontSize: scaleFont(13) }}>
        Check the first digit. Choose an amount or type your own.
      </Text>
      <View style={{ flexDirection: isSmall ? 'column' : 'row', flexWrap: 'wrap', gap: 8 }}>
        {draft.amountChoicesPaise.map(value => {
          const selected = amountPaise === value;
          return (
            <TouchableOpacity
              key={value}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => onChange(amountInput(value))}
              style={{
                flexGrow: 1, minHeight: 44, paddingHorizontal: 12, justifyContent: 'center',
                borderRadius: 10, borderWidth: 1, maxWidth: '100%',
                borderColor: selected ? colors.primary : colors.border,
                backgroundColor: selected ? colors.primaryLight : colors.card,
              }}
            >
              <Text
                numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.72}
                style={{ fontSize: scaleFont(16), fontWeight: '600', color: colors.text, textAlign: 'center' }}
              >
                {selected ? '✓ ' : ''}{formatCurrencyAmount(value, currency)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}
