/*
 * Bundle entry. Import order = rail order: register every surface, then boot.
 */
import { boot } from './core/app';
import './surfaces/index';

boot();
