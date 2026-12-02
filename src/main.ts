import './styles.css';
import { mountApp } from './ui/app';

const root = document.getElementById('app');
if (!root) {
  throw new Error('找不到 #app 挂载节点');
}

mountApp(root);
