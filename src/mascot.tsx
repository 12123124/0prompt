/**
 * 0prompt's canonical pixel mascot, rasterized to terminal half-block cells.
 * Each terminal cell carries two square pixels vertically (▀ / ▄), so the
 * creature keeps the original artwork's wide 1.8:1 silhouette instead of
 * appearing vertically stretched in terminals with tall character cells.
 */
import React from 'react';
import { Box, Text } from 'ink';

export const MASCOT_COLOR = '#FE2D2B';

const FULL_MASK = [
  '0000000000011000000001100000000000',
  '0000000000011000000001100000000000',
  '0000000000000110000110000000000000',
  '0000000000000110000110000000000000',
  '0000000001111111111111111000000000',
  '0000000001111111111111111000000000',
  '0000000001100111111110011000000000',
  '0000000001100111111100011000000000',
  '0000001111100001111000011111000000',
  '0000011111100001111000111111100000',
  '0011111111111111111111111111111100',
  '0011000001111111111111111000001100',
  '0011000001111111111111111000001100',
  '1111110001111111111111111000111111',
  '1111110001111111111111111000111111',
  '1100110001100110000110011000110011',
  '1100110001100110000110011000110011',
  '0000000001100110000110011000000000',
  '0000000001100110000110011000000000',
] as const;

const COMPACT_MASK = [
  '000000001000000100000000',
  '000000000110011000000000',
  '000000000110011000000000',
  '000000011111111110000000',
  '000000010111111010000000',
  '000011110001100011110000',
  '000011110001100011110000',
  '011111111111111111111110',
  '011000011111111110000110',
  '111100011111111110001111',
  '100100010110011010001001',
  '100100010110011010001001',
  '000000010110011010000000',
] as const;

function halfBlockLines(mask: readonly string[]): string[] {
  const lines: string[] = [];
  for (let y = 0; y < mask.length; y += 2) {
    let line = '';
    for (let x = 0; x < mask[y]!.length; x++) {
      const top = mask[y]![x] === '1';
      const bottom = mask[y + 1]?.[x] === '1';
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line.replace(/ +$/g, ''));
  }
  return lines;
}

export function Mascot({ compact = false }: { compact?: boolean }) {
  const lines = halfBlockLines(compact ? COMPACT_MASK : FULL_MASK);
  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, index) => (
        <Text key={index} color={MASCOT_COLOR} wrap="truncate-end">{line}</Text>
      ))}
    </Box>
  );
}
