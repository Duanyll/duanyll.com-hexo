---
title: 算法分析与复杂度理论 - 作业 2
tags:
  - 题解
  - 算法分析
hidden: true
---

![提交记录](https://img.duanyll.com/img/972273a0.png)

## 7. 整数反转

https://leetcode.cn/problems/reverse-integer/

假设环境不允许存储 64 位整数，所以我们利用 64 位浮点数。`double` 的尾数部分有 53 位，可以存储 15-16 位的十进制整数而不丢失精度。注意输入时小心处理溢出，但 LeetCode 很贴心地启用了 Clang 的 Sanitizer，可以直接检测到溢出。

```cpp
class Solution {
public:
    int reverse(int x) {
        double result = 0.0;
        double sgn = (x > 0) ? 1 : -1;
        double x_dbl = x;
        uint32_t val = (x_dbl > 0) ? x_dbl : -x_dbl;
        while (val > 0) {
            result *= 10;
            result += val % 10;
            val /= 10;
        }
        result *= sgn;
        if (result < -2147483648. || result > 2147483647.) {
            return 0;
        } else {
            return result;
        }
    }
};
```

## 66. 加一

https://leetcode.cn/problems/plus-one/

直接从后扫到前模拟进位，遇到 9 就变成 0，遇到非 9 就加一后退出循环。如果最高位是 9，最后还要在前面插入一个 1。

```cpp
class Solution {
public:
    vector<int> plusOne(vector<int>& digits) {
        for (int i = digits.size() - 1; i >= 0; i--) {
            digits[i]++;
            if (digits[i] < 10) {
                return digits;
            } else {
                digits[i] = 0;
            }
        }
        digits.insert(digits.begin(), 1);
        return digits;
    }
};
```

## 13. 罗马数字转整数

https://leetcode.cn/problems/roman-to-integer/

从后扫到前，若当前数字大于等于右边一位就加上，否则减去。

```cpp
class Solution {
public:
    int romanToInt(string s) {
        int result = 0;
        int max_val = 0;
        for (int i = s.length() - 1; i >= 0; i--) {
            int val = 0;
            switch (s[i]) {
                case 'I':
                    val = 1;
                    break;
                case 'V':
                    val = 5;
                    break;
                case 'X':
                    val = 10;
                    break;
                case 'L':
                    val = 50;
                    break;
                case 'C':
                    val = 100;
                    break;
                case 'D':
                    val = 500;
                    break;
                case 'M':
                    val = 1000;
                    break;
            }
            if (val >= max_val) {
                max_val = val;
                result += val;
            } else {
                result -= val;
            }
        }
        return result;
    }
};
```
