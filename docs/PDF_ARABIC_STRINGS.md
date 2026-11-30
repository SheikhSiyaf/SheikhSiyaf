# PDF Arabic strings: for a native speaker to review before launch

Every Arabic word or phrase the PDF documents print is listed here, with the English it stands for, so it can be checked in one sitting. Each phase adds its own section. Status: **not yet reviewed by a native speaker**.

## Engine (Phase B)
| English | Arabic | Where |
|---|---|---|
| Page 2 of 3 | صفحة 2 من 3 | footer of every page |

## Amount in words (Phase B)
Grammar rules followed (please confirm): the riyal count is written in the masculine; the halala count in the feminine (opposite gender of the number); 1 and 2 use the dual/singular forms (ريال سعودي واحد، ريالان سعوديان، هللة واحدة، هللتان); 3 to 10 take the plural (ريالات سعودية، هللات); 11 to 99 take the accusative singular with tanween (ريالاً سعودياً); round hundreds and thousands stay singular (مائة ريال سعودي، مائتا ألف ريال سعودي); the line ends with فقط.

| Amount | Arabic |
|---|---|
| 0 | صفر ريال سعودي فقط |
| 1 | ريال سعودي واحد فقط |
| 2 | ريالان سعوديان فقط |
| 3 | ثلاثة ريالات سعودية فقط |
| 11 | أحد عشر ريالاً سعودياً فقط |
| 100 | مائة ريال سعودي فقط |
| 0.01 | هللة واحدة فقط |
| 0.02 | هللتان فقط |
| 0.03 | ثلاث هللات فقط |
| 0.50 | خمسون هللة فقط |
| 2,587.50 | ألفان وخمسمائة وسبعة وثمانون ريالاً سعودياً وخمسون هللة فقط |
| 7,302.50 | سبعة آلاف وثلاثمائة واثنان ريالاً سعودياً وخمسون هللة فقط |
| 1,000,000 | مليون ريال سعودي فقط |
| 3,500,000 | ثلاثة ملايين وخمسمائة ألف ريال سعودي فقط |

Open question for the reviewer: "واثنان ريالاً" (…302) is the form the code writes; some style guides write "واثنان" only for the masculine nominative and prefer "وإثنين" in this position. Tell us which house style to use.

Word lists (all of them live in `src/pdf/words.ts`): units, teens, tens, hundreds, and the scale words ألف / آلاف / ألفاً, مليون / ملايين / مليوناً, مليار / مليارات / ملياراً.
