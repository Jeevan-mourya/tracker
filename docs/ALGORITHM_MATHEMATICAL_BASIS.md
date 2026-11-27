# Mathematical & Algorithmic Basis
## Optical Trajectory Metrology Workstation

| Document Field | Value |
| :--- | :--- |
| **Document ID** | `OTMW-AMB-001` |
| **Software Version** | `1.0.0` |
| **Unit Contract** | Length: `m` \| Time: `s` \| Velocity: `m/s` \| Accel: `m/s^2` \| Angle: `deg`/`rad` \| Image: `px` \| Temp: `degC` \| Pressure: `hPa` \| Humidity: `% RH` |
| **Applicable Standards** | NABL-141 Issue 04; JCGM 100:2008 (GUM); IS/ISO/IEC 17025:2017; ISO 1151-1; FIPS 180-4 |

---

## 1. Hartley-Normalized 11-Parameter DLT & Row-Normalized 4×3 Triangulation

### 1.1 Isotropic Normalization (`src/utils/calibration.ts`)
Given $N \ge 6$ non-coplanar 3D control points $\mathbf{X}_i = (X_i, Y_i, Z_i)^T$ (in `m`) and undistorted image coordinates $\mathbf{x}_i = (u_i, v_i)^T$ (in `px`), isotropic similarity transforms $T_{2D} \in \mathbb{R}^{3\times 3}$ and $T_{3D} \in \mathbb{R}^{4\times 4}$ translate centroids to the origin and scale mean Euclidean distances to $\sqrt{2}$ (2D) and $\sqrt{3}$ (3D):
$$\tilde{\mathbf{x}}_i = T_{2D}\begin{bmatrix}u_i\\v_i\\1\end{bmatrix}, \qquad \tilde{\mathbf{X}}_i = T_{3D}\begin{bmatrix}X_i\\Y_i\\Z_i\\1\end{bmatrix}$$

The normalized $2N \times 12$ linear DLT design matrix $\tilde{A}\tilde{\mathbf{p}} = \mathbf{0}$ is solved by bounded symmetric Jacobi eigendecomposition of $\tilde{A}^T\tilde{A}$ (`MAX_JACOBI_SVD12_SWEEPS = 35`), selecting the minimum-eigenvalue singular vector $\tilde{\mathbf{p}}$, reshaping into $\tilde{P} \in \mathbb{R}^{3\times 4}$, and denormalizing analytically:
$$P = T_{2D}^{-1}\,\tilde{P}\,T_{3D}, \qquad \text{normalized so } p_{34} = 1 \text{ (or } \|\mathbf{p}_3\| = 1\text{)}$$
Hard conditioning gates reject calibration matrices exceeding active profile `maxConditionNumber` (`1e6` for `NABL141_DEFAULT`; `1e5` for `DRDO_RANGE_STRICT`) or reprojection residual `maxReprojRejectionPx` (`50.0 px` / `8.0 px`).

### 1.2 Row-Normalized Householder QR Triangulation & Handedness-Invariant Ray Orientation (`src/utils/triangulation.ts`)
For a stereo camera pair $(P^{(1)}, P^{(2)})$ with undistorted image observations $(u_1, v_1)$ and $(u_2, v_2)$, the inhomogeneous linear triangulation system $A\mathbf{X} = \mathbf{b}$ ($A \in \mathbb{R}^{4\times 3}$, $\mathbf{b} \in \mathbb{R}^4$) is formed from rows $\mathbf{p}_r^{(c)}$ of each camera:
$$\begin{bmatrix} u_1 p_{31}^{(1)} - p_{11}^{(1)} & u_1 p_{32}^{(1)} - p_{12}^{(1)} & u_1 p_{33}^{(1)} - p_{13}^{(1)} \\ v_1 p_{31}^{(1)} - p_{21}^{(1)} & v_1 p_{32}^{(1)} - p_{22}^{(1)} & v_1 p_{33}^{(1)} - p_{23}^{(1)} \\ u_2 p_{31}^{(2)} - p_{11}^{(2)} & u_2 p_{32}^{(2)} - p_{12}^{(2)} & u_2 p_{33}^{(2)} - p_{13}^{(2)} \\ v_2 p_{31}^{(2)} - p_{21}^{(2)} & v_2 p_{32}^{(2)} - p_{22}^{(2)} & v_2 p_{33}^{(2)} - p_{23}^{(2)} \end{bmatrix} \mathbf{X} = \begin{bmatrix} p_{14}^{(1)} - u_1 p_{34}^{(1)} \\ p_{24}^{(1)} - v_1 p_{34}^{(1)} \\ p_{14}^{(2)} - u_2 p_{34}^{(2)} \\ p_{24}^{(2)} - v_2 p_{34}^{(2)} \end{bmatrix}$$
Each row is Euclidean-normalized before Householder QR factorization (`solveLeastSquaresQR4x3`), guaranteeing scale-invariant numerical stability for close+wide camera pairs without forming normal equations $A^T A$.

**Handedness-Invariant Orientation & Degeneracy Guards:**
- Projective sign of each camera $P^{(c)}$ is oriented once against calibration control points such that calibration centroid projective depth satisfies $w_c(\bar{\mathbf{X}}_{\text{cal}}) > 0$ (never multiplying by $\text{sign}(\det(M))$, which would invert rays for image-$v$-down / world-$Y$-up cameras where $\det(K) < 0$).
- Camera optical centers $\mathbf{C}_c = -M_c^{-1}\mathbf{p}_{4}^{(c)}$ define physical unit rays $\hat{\mathbf{v}}_c = \frac{\mathbf{X} - \mathbf{C}_c}{\|\mathbf{X} - \mathbf{C}_c\|}$.
- Triangulation rejects:
  1. **Principal-plane / behind-camera singularities** ($w_c$ inconsistent with calibration centroid or $|w_c| < 10^{-9}$),
  2. **Anti-parallel opposing cameras** ($\hat{\mathbf{v}}_1 \cdot \hat{\mathbf{v}}_2 < -\cos\theta_{\min}$),
  3. **Nearly parallel rays** ($\angle(\hat{\mathbf{v}}_1, \hat{\mathbf{v}}_2) < \theta_{\min}$),
  4. **Excessive condition number or reprojection error** exceeding active profile limits, or non-finite output coordinates.

---

## 2. Bounded 3×3 Jacobi SVD Kabsch Pose & Levenberg-Marquardt PnP (`src/math/monocular6DoF.ts`)

Given 3D body-frame marker coordinates $\{\mathbf{b}_i\}$ and observed world-frame coordinates $\{\mathbf{w}_i\}$ with centroids $\bar{\mathbf{b}}, \bar{\mathbf{w}}$, the $3\times 3$ cross-covariance matrix is:
$$H = \sum_{i=1}^{M} (\mathbf{b}_i - \bar{\mathbf{b}})(\mathbf{w}_i - \bar{\mathbf{w}})^T$$
The SVD $H = U\Sigma V^T$ is computed via exact 3×3 symmetric Jacobi rotations (`MAX_JACOBI_SVD_SWEEPS = 30`) with upfront finite-entry checks. Proper rotation is enforced by reflection correction:
$$d = \text{sign}\big(\det(V U^T)\big) \in \{-1, +1\}, \qquad R = V\,\text{diag}(1, 1, d)\,U^T \in SO(3), \qquad \mathbf{t} = \bar{\mathbf{w}} - R\bar{\mathbf{b}}$$
This formulation remains numerically stable to $< 10^{-9}\text{ rad}$ on anisotropic $50:1$ slender missile/projectile marker constellations. Monocular PnP initializes via bounded POSIT (`MAX_POSIT_ITERATIONS = 10`) and refines rotation/translation via bounded Levenberg-Marquardt damping minimizing reprojection squared error.

---

## 3. Brown-Conrady 5-Parameter Lens Distortion (`src/utils/calibration.ts`, `src/math/monocular6DoF.ts`)

In normalized pinhole coordinates $(x, y)$ with $r^2 = x^2 + y^2$, the forward Brown-Conrady model with coefficients $(k_1, k_2, p_1, p_2, k_3)$ is:
$$x_d = x(1 + k_1 r^2 + k_2 r^4 + k_3 r^6) + 2p_1 xy + p_2(r^2 + 2x^2)$$
$$y_d = y(1 + k_1 r^2 + k_2 r^4 + k_3 r^6) + p_1(r^2 + 2y^2) + 2p_2 xy$$
Inverse undistortion solves $\mathbf{f}(x, y) - (x_d, y_d)^T = \mathbf{0}$ via analytic $2\times 2$ Jacobian Newton-Raphson iteration bounded by `MAX_BROWN_CONRADY_ITERATIONS = 25` (`calibration.ts`) and `MAX_UNDISTORT_NEWTON_ITERATIONS = 15` (`monocular6DoF.ts`) with finite entry/exit guards and convergence tolerance $< 10^{-12}$ normalized units ($< 10^{-6}\text{ px}$).

---

## 4. Non-Uniform Fritsch-Carlson PCHIP Kinematics (`src/utils/physics.ts`, `src/utils/stereoTemporalFusion.ts`)

For strictly increasing timestamps $t_0 < t_1 < \dots < t_{n-1}$ with step sizes $h_k = t_{k+1} - t_k > 0$ and secant slopes $\delta_k = \frac{y_{k+1} - y_k}{h_k}$, interior first derivatives $d_k$ use the Fritsch-Carlson weighted harmonic mean whenever $\delta_{k-1}\delta_k > 0$:
$$w_1 = 2h_k + h_{k-1}, \qquad w_2 = h_k + 2h_{k-1}, \qquad d_k = \frac{w_1 + w_2}{\frac{w_1}{\delta_{k-1}} + \frac{w_2}{\delta_k}}$$
and $d_k = 0$ at local extrema ($\delta_{k-1}\delta_k \le 0$). Endpoint slopes use non-centered three-point shape-preserving finite differences. Second derivatives (accelerations $a_k$) apply the same non-uniform Fritsch-Carlson operator to the velocity series, preserving monotonicity and recovering exact constant acceleration on non-uniform quadratic trajectories ($y(t) = -\frac{1}{2}gt^2$).

---

## 5. NABL-141 Issue 04 / JCGM 100 (GUM) Uncertainty & ISO 17025 Cl. 7.8.6 Guard-Band Rules (`src/utils/metrologyErrorEngine.ts`)

### 5.1 Combined Standard Uncertainty & Effective Degrees of Freedom
Independent Type A ($u_A$, $\nu_A = n - 1$) and Type B ($u_{B,j}$, $\nu_{B,j}$) components combine by RSS:
$$u_c = \sqrt{\sum_{i} u_i^2}, \qquad \nu_{\text{eff}} = \left\lfloor \frac{u_c^4}{\sum_{i} \frac{u_i^4}{\nu_i}} \right\rfloor$$
Floor truncation follows JCGM 100 Clause G.4.1. Expanded uncertainty at $95.45\%$ confidence is:
$$U_{95.45} = k_{95.45}(\nu_{\text{eff}})\cdot u_c$$
where $k_{95.45}(\nu_{\text{eff}})$ is interpolated conservatively from GUM Table G.2 stored in `src/config/metrologyStandardsProfile.ts`. Filter-attenuated derivative bounds ($\eta_{\text{filt}} = \min(1, \sqrt{2 f_c \Delta t})$, $\sigma_v$, $\sigma_a$) are reported separately and never mixed into positional RSS.

### 5.2 Guard-Band Decision Rule (IS/ISO/IEC 17025:2017 Cl. 7.8.6 / ILAC-G8)
With guard band $w = U_{95.45}$ against specification tolerance $T$:
- **CONFORMING:** $y + U_{95.45} \le T$ (false-accept risk $\le 2.28\%$)
- **INDETERMINATE / GUARD-BAND RISK:** $y \le T < y + U_{95.45}$
- **NON-CONFORMING:** $y > T$

When total spatial displacement span $S < 0.10\text{ m}$ (**Micro-Displacement Regime**), relative span-normalized $\text{NRMSE}\%$ is omitted (`null`) to prevent $1/S$ blow-up; conformity is evaluated strictly on absolute $U_{95.45}$.

---

## 6. Non-Mutating Thermal Scale Correction & Cramer (1993) / Davis (1992) Moist-Air Acoustics (`src/utils/metrologicalTraceability.ts`)

### 6.1 Active Thermal Scale-Bar Expansion & Residual Thermal Uncertainty
Nominal scale-bar length $L_0$ calibrated at $T_{\text{ref}} = 20.0\,^\circ\text{C}$ is never mutated in state. At ambient range temperature $T$ (`degC`) with profile linear CTE $\alpha$ ($\text{K}^{-1}$):
$$\lambda_T = 1 + \alpha (T - 20.0), \qquad L_{\text{eff}} = L_0 \cdot \lambda_T, \qquad \text{px/m}_{\text{eff}} = \frac{\text{stickPx}}{L_{\text{eff}}}$$
Given temperature measurement uncertainty $\Delta T_{\text{unc}}$ (`degC`, rectangular half-width), the Type B residual thermal standard uncertainty contributed to scale length is:
$$u_{\Delta T} = \frac{L_{\text{eff}} \cdot \alpha \cdot \Delta T_{\text{unc}}}{\sqrt{3}}$$

### 6.2 Moist-Air Speed of Sound $a(T, P, RH)$
Local thermodynamic speed of sound $a(T, P, RH)$ (in `m/s`) at temperature $T$ (`degC`), barometric pressure $P$ (`hPa` $\to 100 P\text{ Pa}$), and relative humidity $RH \in [0, 100]\,\%$ is evaluated via **Davis (1992)** saturation vapor pressure $p_{sv}(T)$ and enhancement factor $f(P, T)$ feeding water-vapor mole fraction $x_w = (RH/100)\,f(P, T)\,p_{sv}(T)/P_{\text{Pa}}$, combined with **Cramer (1993)** 16-term empirical polynomial $a(t, p, x_w, x_c)$ (at $x_c = 400\text{ ppm}$ $\text{CO}_2$). Local Mach number is $M = v / a(T, P, RH)$.

---

## 7. FIPS 180-4 SHA-256 Provenance & GENESIS Hash Chain (`src/utils/provenanceHash.ts`, `src/utils/auditTrail.ts`)

- **Chunked Media Digest:** Files are read sequentially in bounded slices (`4 MiB` chunks) through a pure TypeScript FIPS 180-4 SHA-256 streaming hasher (or WebCrypto subtle digest where available for single blocks), outputting a deterministic 64-character lowercase hex digest without loading multi-GB files into RAM.
- **Canonical State Digest:** Project state objects are recursively canonicalized with lexicographically sorted keys and finite-number normalization before UTF-8 SHA-256 hashing.
- **Hash-Chained IST Audit Trail:** Each audit entry $e_k$ stores `seq = k`, `timestampIst` (`YYYY-MM-DDTHH:MM:SS+05:30 (IST)`), `eventType`, `summary`, `details`, `prevHash` (`'GENESIS'` for $k = 1$, else $e_{k-1}.\text{entryHash}$), and:
  $$e_k.\text{entryHash} = \text{SHA256}\big(\text{canonicalJson}(\{seq, timestampIst, eventType, summary, details, prevHash\})\big)$$
  Live verification recomputes every hash from `GENESIS`; any insertion, deletion, reordering, or field mutation immediately triggers `TAMPER DETECTED`.

---

## 8. Verification & Validation Boundary (Tier 1 vs. Tier 2)

- **Tier 1 (Software-Verified):** Every equation in Sections 1–7 is verified analytically to tight numerical tolerances (`< 1e-6 m`, `< 1e-9 rad`, `< 1e-6 px`, `< 1e-9 m/s^2`, exact GUM Table G.2 values, exact NIST FIPS 180-4 test vectors) by `tests/*.test.ts` and `BIST-01`..`BIST-06`.
- **Tier 2 (Physical Lab / Range V&V):** Physical fidelity of real optical range cameras, thermal gradients across reference artifacts, atmospheric turbulence, and physical witness-target truth trajectories requires independent range trials and accredited CSIR-NPL / NABL laboratory calibration.
