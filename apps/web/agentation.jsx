// SPDX-License-Identifier: GPL-3.0-or-later
import { Agentation } from 'agentation';
import { createRoot } from 'react-dom/client';

const container = document.createElement('div');
document.body.append(container);
createRoot(container).render(<Agentation />);
