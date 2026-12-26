---
title: 数值分析作业 - 非线性求解方程
tags:
  - 数值分析
---

## Problem 1

![](https://img.duanyll.com/img/20230318170803.png)

分析收敛阶:

1. 二分法每步将误差缩小 $\frac{1}{2}$, 线性收敛, 收敛阶为 $1$, $C=\frac{1}{2}$
2. 割线法收敛阶为 $\frac{1+\sqrt{5}}{2}\approx1.62$
3. 不动点迭代 $g'(r)=-1$, 收敛阶为 $1$, $C=1$
4. 不动点迭代 $g'(r)=\frac{1}{3}$, 收敛阶为 $1$, $C=\frac{1}{3}$
5. 牛顿法收敛阶为 $2$

先比较收敛阶大小, 收敛阶为 $1$ 时比较 $C$ 的大小, 可以判断收敛速度: $5>2>4>1>3$

## Problem 2

![](https://img.duanyll.com/img/20230318173349.png)

$$
g(x)=x-\frac{f(x)}{f'(x)}
$$

$$
g'(x)=1-1+\frac{f(x)f''(x)}{(f'(x))^2}
$$

$$
g'(r)=\frac{f(r)f''(r)}{(f'(r))^2}=0
$$

$$
g''(r)=\frac{f''(r)}{f'(r)}-f(r) \left(\frac{2
   f''(r)^2}{f'(r)^3}-\frac{f^{(3)}(r)}{f'(r)^2}\right)=0
$$

$$
g^{(k)}(x)=\sum_{i=0}^k C_k^i\left(\frac{f^{(i)}(x)}{f'(x)}\right)^{(k-i)}
$$

$$
g'(r)=g''(r)=\cdots=g^{(m-1)}(r)=0,g^{(m)}(r)\neq0
$$

则牛顿法对应的不动点迭代 $m$ 阶收敛, 误差满足

$$
\lim_{i\to\infty}\frac{e_{i+1}}{e_i^m}=\left|\frac{f^{(m)}(x)}{m!f'(x)}\right|\label{1}
$$

## Problem 3

![](https://img.duanyll.com/img/20230318185137.png)

$$
g(x)=x\implies x_1=1,x_2=\frac{3}{2}
$$

$g'(x_1)=\frac{1}{2}<1\implies$ 局部收敛

$g'(x_2)=\frac{3}{2}>1\implies$ 不收敛

## Problem 4

![](https://img.duanyll.com/img/20230318185502.png)

$$
f'(r)=f''(r)=0,f^{(3)}(r)=6
$$

则 $r=2$ 是三重根, 牛顿法不二次收敛,

$$
\lim_{i\to\infty}\frac{e_{i+1}}{e_i}=\frac{m-1}{m}=\frac{2}{3}
$$

## Problem 5

![](https://img.duanyll.com/img/20230318192743.png)

$$
f'(2)=8,f''(2)=12
$$

则牛顿法局部二次收敛, 有

$$
\lim_{i\to\infty}=\frac{e_{i+1}}{e_i^2}=\left|\frac{f''(r)}{2f'(r)}\right|
$$

估计

$$
\frac{e_5}{e_4^2}\approx\frac{12}{2\times8}\implies e_5\approx7.5\times10^{-13}
$$

$$
f'(0)=-4,f''(0)=0,f^{(3)}(0)=6
$$

由 $(\ref{1})$ 的结论

$$
\lim_{i\to\infty}=\frac{e_{i+1}}{e_i^3}=\left|\frac{f'''(r)}{3!f'(r)}\right|=\frac{1}{4}
$$

估计

$$
e_5\approx\frac{1}{4}e_4^3=2.5\times10^{-19}
$$

## Problem 6

![](https://img.duanyll.com/img/20230318205332.png)

$$
\vec{F}(u,v)=\begin{pmatrix}
    u^2+v^2-1\\
    (u-1)^2+v^2-1
\end{pmatrix}
$$

$$
J(x)=\frac{\p\vec{F}(u,v)}{\p(u,v)}=\begin{pmatrix}
    2u&2v\\
    2(u-1)&2v
\end{pmatrix}
$$

$$
X_1=X_0-J^{-1}(X_0)F(X_0)=\begin{pmatrix}
    1\\
    1
\end{pmatrix}-\begin{pmatrix}
    2 & 2\\
    0 & 2
\end{pmatrix}^{-1}\begin{pmatrix}
    1\\
    1
\end{pmatrix}=\begin{pmatrix}
    \frac{3}{2}\\
    1
\end{pmatrix}
$$

$$
X_2=X_1-J^{-1}(X_1)F(X_1)=\begin{pmatrix}
    1\\
    1
\end{pmatrix}-\begin{pmatrix}
    3 & 2\\
    1 & 2
\end{pmatrix}^{-1}\begin{pmatrix}
    \frac{3}{2}\\
    1
\end{pmatrix}=\begin{pmatrix}
    \frac{9}{4}\\
    \frac{1}{4}
\end{pmatrix}
$$

## Problem 7

![](https://img.duanyll.com/img/20230318211206.png)

### 二分法

```mathematica
precision = 10;
binarySearch[fun_, var_, l0_, r0_, delta_] :=
  Module[{f, a, b, fa, fb, l, r, \[Rho],
    n}, (f[x_] = N[fun /. var -> x, precision];
    \[Rho] = 1/2;
    l[1] = l0;
    r[1] = r0;
    n = 1;
    While[r[n] - l[n] > delta,
     mid = (l[n] + r[n])/2;
     If[f[mid] > 0, (
       l[n + 1] = l[n];
       r[n + 1] = mid;
       ), (
       l[n + 1] = mid;
       r[n + 1] = r[n];
       )];
     n++;];
    Print[
     TableForm[
      Table[NumberForm[#, precision] & /@ {l[i], r[i],
         f[(l[i] + r[i])/2]}, {i, 1, n - 1}],
      TableHeadings -> {Range[n - 1], {"l", "r", "f(mid)"}}]];
    Return[{l[n], r[n]}];)];
binarySearch[E^x + x - 7, x, 0., 3., 1.*^-8]
```

![](https://img.duanyll.com/img/20230318213719.png)

### 不动点迭代

构造一种可行的不动点迭代形式

$$
e^x+x=7\implies x=\ln(7-x)
$$

```mathematica
NestList[Log[7 - #] &, 0., 20] // InputForm
```

```mathematica
{0., 1.9459101490553132, 1.6201977869925166, 1.6826516101163946,
 1.6709747561453339, 1.673168340375046, 1.6727566260886084,
 1.6728339137527832, 1.6728194056442924, 1.6728221290601764,
 1.6728216178297926, 1.6728217137962444, 1.672821695781745,
 1.6728216991633662, 1.6728216985285795, 1.6728216986477396,
 1.6728216986253712, 1.67282169862957, 1.672821698628782,
 1.67282169862893, 1.6728216986289022}
```

### 牛顿法

$$
f(x)=e^x+x-7
$$

$$
x_{i+1}=x_i-\frac{f(x_i)}{f'(x_i)}=x-\frac{e^x+x-7}{e^x+1}
$$

```mathematica
NestList[# - (E^# + # - 7)/(E^# + 1) &, 0., 20] // InputForm
```

```mathematica
{0., 3., 2.2371293658878337, 1.7930473102816238, 1.6787764832017877,
 1.6728366106108064, 1.6728216987225175, 1.6728216986289066,
 1.6728216986289064, 1.6728216986289066, 1.6728216986289064,
 1.6728216986289066, 1.6728216986289064, 1.6728216986289066,
 1.6728216986289064, 1.6728216986289066, 1.6728216986289064,
 1.6728216986289066, 1.6728216986289064, 1.6728216986289066,
 1.6728216986289064}
```

### 试位法

```mathematica
tryPosition[fun_, var_, l0_, r0_, it_] := Module[{f, l, r, c, n}, (
    f[x_] = N[fun /. var -> x, precision];
    l[1] = l0;
    r[1] = r0;
    n = 1;
    Do[
     c[n] = (r[n] f[l[n]] - l[n] f[r[n]])/(f[l[n]] - f[r[n]]);
     If[f[l[n]] f[c[n]] > 0, (
       l[n + 1] = l[n];
       r[n + 1] = c[n];
       ), (
       l[n + 1] = c[n];
       r[n + 1] = r[n];
       )];
     n++;, it];
    Print[
     TableForm[
      Table[NumberForm[#, precision] & /@ {l[i], r[i], c[i],
         f[c[i]]}, {i, 1, n - 1}],
      TableHeadings -> {Range[n - 1], {"a", "b", "c", "f(c)"}}]];
    Return[{l[n], r[n]}];)];
tryPosition[E^x + x - 7, x, 0., 3., 20]
```

![](https://img.duanyll.com/img/20230318221639.png)

关于收敛性的比较: 运行结果表明所有的方法都能收敛到唯一的零点. 与 `NSolveValue` 直接求解的结果作比较, 绘制绝对误差的绝对值 (对数尺度纵坐标):

![](https://img.duanyll.com/img/20230322102542.png)

可以看出不同算法的收敛速度, 从快到慢排序:

1. 牛顿法
2. 不动点迭代
3. 试位法
4. 二分法
